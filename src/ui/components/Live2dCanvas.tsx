// Live2D 桌宠渲染。
//
// 三条约束决定了这里的写法：
//   1. **不阻塞 UI**：pixi / cubism core / 模型全部懒加载，不用桌宠的人
//      一个字节都不会下载，启动路径上没有任何额外开销。
//   2. **走本地协议**：PIXI 用 XHR 读 .moc3 和贴图，跨源请求必须带 CORS 头。
//      asset:// 没有这些头（实测 Failed to fetch），所以模型从
//      http://rpreview.localhost/live2d/... 取，那个协议是我们自己造的。
//   3. **释放干净**：切模型或关闭时必须 destroy，否则 WebGL 上下文会泄漏，
//      多切几次就白屏。

import { useEffect, useRef, useState } from 'react';
import { call } from '@/ui/api';
import { log } from '@/core/log';
import { live2dBridge, type Live2dControl } from '@/ui/components/live2dBridge';
import { t as i18nT } from '@/core/i18n';

interface Props {
  /** 模型目录名，例如 hiyori_free */
  dir: string;
  /** 清单文件名，例如 hiyori_free_t08.model3.json */
  manifest: string;
  /** 画布尺寸（CSS 像素） */
  width: number;
  height: number;
}


/**
 * 懒加载 Cubism 4 Core。
 *
 * 核心文件放在 public/ 下，通过 script 标签加载 —— 这是唯一能保证
 * UMD 的 `window.Live2DCubismCore = ...` 真正执行的方式。
 * 加载一次后就不再插入，多个宠物实例共用。
 */
let corePromise: Promise<void> | null = null;

function ensureCubismCore(): Promise<void> {
  const w = window as unknown as { Live2DCubismCore?: unknown };
  if (w.Live2DCubismCore) return Promise.resolve();
  if (corePromise) return corePromise;

  corePromise = new Promise<void>((resolve, reject) => {
    const el = document.createElement('script');
    el.src = '/live2dcubismcore.min.js';
    el.async = true;
    el.onload = () => {
      if (w.Live2DCubismCore) resolve();
      else reject(new Error(i18nT('pet.live2dCoreNotRegistered')));
    };
    el.onerror = () => reject(new Error(i18nT('pet.live2dCoreLoadFailed')));
    document.head.appendChild(el);
  });

  // 失败要允许重试，否则一次网络抖动就永久不可用
  corePromise.catch(() => {
    corePromise = null;
  });
  return corePromise;
}

// 诊断用：记录最后一次走网络的请求地址。
// 这个环境的 webview 里 fetch/XHR 全被拦，出问题时必须知道是哪个 URL，
// 否则只能靠猜。
function installNetProbe() {
  const w = window as unknown as { __lastXhrUrl?: string; __netProbeInstalled?: boolean };
  if (w.__netProbeInstalled) return;
  w.__netProbeInstalled = true;

  const origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (
    this: XMLHttpRequest,
    ...args: unknown[]
  ) {
    try {
      w.__lastXhrUrl = String(args[1] ?? '');
    } catch {
      /* 忽略 */
    }
    // 参数原样透传
    return (origOpen as (...a: unknown[]) => void).apply(this, args);
  };

  const desc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
  if (desc?.set) {
    Object.defineProperty(HTMLImageElement.prototype, 'src', {
      set(v: string) {
        w.__lastXhrUrl = `img:${v}`;
        desc.set!.call(this, v);
      },
      get: desc.get,
    });
  }
}

/**
 * 内存 XHR。
 *
 * 这个 WebView2 里 **XHR 完全不可用**：外部网络、自定义协议、本机 127.0.0.1、
 * 甚至 blob: URL 全都 `Network error`。（`<img>` 能加载 blob，所以图片没问题。）
 *
 * pixi-live2d-display 用 XHR 读 .moc3 和 motion json，因此这里用 FileReader
 * 实现一个只服务「我们自己造的 blob URL」的 XHR 替身：
 *   - 命中内存映射 → 用 FileReader 读字节，按 responseType 返回
 *   - 未命中 → 交还给原生 XHR（保持其它行为不变）
 *
 * 之所以可行：这些字节本来就在 JS 里（从 Rust 读进来的 File 对象），
 * 不需要经过网络栈。
 */

type BlobMap = Map<string, Blob>;

const blobMap: BlobMap = new Map();

/** 记录 createObjectURL 产生的映射，供内存 XHR 查表 */
function hookCreateObjectURL() {
  const w = window as unknown as { __blobHookInstalled?: boolean };
  if (w.__blobHookInstalled) return;
  w.__blobHookInstalled = true;

  const orig = URL.createObjectURL.bind(URL);
  URL.createObjectURL = (obj: Blob | MediaSource) => {
    const url = orig(obj);
    if (obj instanceof Blob) blobMap.set(url, obj);
    return url;
  };
}

function installMemoryXhr() {
  const w = window as unknown as { __memXhrInstalled?: boolean };
  if (w.__memXhrInstalled) return;
  w.__memXhrInstalled = true;

  const Native = window.XMLHttpRequest;

  class MemXhr extends EventTarget {
    // —— 原生 XHR 的公开字段（PIXI 只用到这几个）——
    readyState = 0;
    status = 0;
    response: unknown = null;
    responseType = '';
    responseText = '';
    withCredentials = false;
    timeout = 0;

    onload: ((ev: Event) => void) | null = null;
    onerror: ((ev: Event) => void) | null = null;
    onreadystatechange: ((ev: Event) => void) | null = null;
    onprogress: ((ev: Event) => void) | null = null;

    private url = '';
    private native: XMLHttpRequest | null = null;

    open(method: string, url: string, async = true) {
      this.url = String(url);
      if (!blobMap.has(this.url)) {
        // 不是我们的 blob → 走原生，行为完全保持
        this.native = new Native();
        this.native.open(method, url, async);
        this.native.onload = () => {
          this.status = this.native!.status;
          this.readyState = 4;
          this.response = this.native!.response;
          this.responseText = this.native!.responseText;
          this.dispatchEvent(new Event('load'));
          this.onload?.(new Event('load'));
        };
        this.native.onerror = (e) => {
          this.dispatchEvent(new Event('error'));
          this.onerror?.(e);
        };
      } else {
        this.readyState = 1;
      }
    }

    setRequestHeader(name: string, value: string) {
      this.native?.setRequestHeader(name, value);
    }

    getAllResponseHeaders() {
      return this.native?.getAllResponseHeaders() ?? '';
    }

    overrideMimeType(t: string) {
      this.native?.overrideMimeType(t);
    }

    abort() {
      this.native?.abort();
    }

    send(body?: unknown) {
      if (this.native) {
        this.native.send(body as never);
        return;
      }

      const blob = blobMap.get(this.url);
      if (!blob) {
        queueMicrotask(() => {
          this.dispatchEvent(new Event('error'));
          this.onerror?.(new Event('error'));
        });
        return;
      }

      const rt = this.responseType;
      const reader = new FileReader();

      reader.onload = () => {
        const buf = reader.result as ArrayBuffer;
        try {
          if (rt === 'arraybuffer') {
            this.response = buf;
          } else if (rt === 'blob') {
            this.response = blob;
          } else {
            const text = new TextDecoder().decode(buf);
            this.responseText = text;
            this.response = rt === 'json' ? JSON.parse(text) : text;
          }
        } catch (e) {
          this.status = 0;
          this.dispatchEvent(new Event('error'));
          this.onerror?.(e as Event);
          return;
        }
        this.status = 200;
        this.readyState = 4;
        this.dispatchEvent(new Event('load'));
        this.onload?.(new Event('load'));
        this.onreadystatechange?.(new Event('readystatechange'));
      };

      reader.onerror = () => {
        this.dispatchEvent(new Event('error'));
        this.onerror?.(new Event('error'));
      };

      if (rt === 'blob') reader.readAsArrayBuffer(blob);
      else reader.readAsArrayBuffer(blob);
    }
  }

  (window as unknown as { XMLHttpRequest: unknown }).XMLHttpRequest = MemXhr as unknown;
}

// 模型文件缓存：一次 IPC 读出的字节留着，
// 桌宠和「看板」共用同一份，重挂载时不用再读一遍（几 MB 的 base64）。
const modelFileCache = new Map<string, { rel: string; b64: string }[]>();

async function loadModelFiles(dir: string): Promise<{ rel: string; b64: string }[]> {
  const hit = modelFileCache.get(dir);
  if (hit) return hit;
  const raw = await call<{ rel: string; b64: string }[]>('read_model_files', { dir });
  modelFileCache.set(dir, raw);
  return raw;
}

/**
 * 会话（模型 + 渲染器）是**全局唯一**的。
 *
 * 为什么不再「每个画布一个 PIXI.Application」：
 *   一个 Application 就是一个 WebGL 上下文，浏览器有上限（Chromium 约 16），
 *   超了会强制丢弃最早的上下文 —— 画布直接变空白且不报错。
 *   桌宠和宠物页看板都要渲染同一个模型，切页时一个销一个建，
 *   正是"上下文反复创建销毁 → 被浏览器回收"的典型场景
 *   （日志里实测到 `WebGL 上下文丢失` + `当前存活实例 2`）。
 *   现在改成：模型只建一次，切页时把 canvas 从旧容器搬到新容器。
 */
interface Session {
  dir: string;
  app: PIXIApplication;
  model: Live2dModelLike;
  bridge: Live2dControl;
  width: number;
  height: number;
  host: HTMLElement | null;
  motionGroups: string[];
  /** 上下文丢失时通知当前持有者重建 */
  onLost?: () => void;
}

type PIXIApplication = {
  view: HTMLCanvasElement;
  stage: { addChild: (m: unknown) => void };
  renderer: { resize: (w: number, h: number) => void };
  ticker: { start: () => void; stop: () => void };
  render: () => void;
  destroy: (opts?: unknown) => void;
};

type Live2dModelLike = {
  getLocalBounds: () => { width: number; height: number };
  scale: { set: (v: number) => void };
  x: number;
  y: number;
  destroy: () => void;
};

let session: Session | null = null;
/** 正在创建中的会话（避免并发重复创建） */
let creating: Promise<Session> | null = null;

/** 把模型按给定画布尺寸缩放居中 */
function layout(sess: Session, width: number, height: number) {
  const bounds = sess.model.getLocalBounds();
  const scale = Math.min(width / bounds.width, height / bounds.height) * 0.95;
  sess.model.scale.set(scale);
  sess.model.x = width / 2 - (bounds.width * scale) / 2;
  sess.model.y = height - bounds.height * scale;
  sess.width = width;
  sess.height = height;
}

async function createSession(dir: string, width: number, height: number): Promise<Session> {
  // —— 懒加载：这三行是按需拉取的，不进首屏 bundle ——
  const PIXI = await import('pixi.js');
  // Cubism Core 必须挂在 window 上，且**不能**用 import：
  // 那个文件是 UMD，动态 import 下 Vite 不会执行它的全局赋值，
  // pixi-live2d-display 会报 "Could not find Cubism 4 runtime"。
  await ensureCubismCore();
  // PIXI 6 默认用 eval 编译着色器，但我们的 CSP 禁了 unsafe-eval。
  try {
    const unsafeEval = await import('@pixi/unsafe-eval');
    (unsafeEval as { install: (p: unknown) => void }).install(PIXI);
  } catch {
    /* 拿不到就照常走 */
  }
  (window as unknown as { PIXI: unknown }).PIXI = PIXI;
  const { Live2DModel } = await import('pixi-live2d-display/cubism4');

  const app = new PIXI.Application({
    width,
    height,
    backgroundAlpha: 0,
    antialias: true,
    autoDensity: true,
    resolution: window.devicePixelRatio || 1,
  }) as unknown as PIXIApplication;

  installNetProbe();
  hookCreateObjectURL();
  installMemoryXhr();

  const raw = await loadModelFiles(dir);
  log(
    'info',
    'live2d',
    `读取 ${dir} 文件 ${raw.length} 个，base64 合计 ${Math.round(
      raw.reduce((n, f) => n + f.b64.length, 0) / 1024,
    )} KB`,
  );
  const files = raw.map((item) => {
    const bin = Uint8Array.from(atob(item.b64), (c) => c.charCodeAt(0));
    const name = item.rel.split('/').pop() ?? item.rel;
    const file = new File([bin], name, { type: 'application/octet-stream' });
    Object.defineProperty(file, 'webkitRelativePath', { value: item.rel });
    return file;
  });
  if (files.length === 0) throw new Error(i18nT('pet.live2dEmptyFiles'));

  const m = await Live2DModel.from(files, { autoInteract: false });
  const model = m as unknown as Live2dModelLike;
  app.stage.addChild(m);

  const bounds = model.getLocalBounds();
  log(
    'info',
    'live2d',
    `${dir} 模型已建：bounds ${Math.round(bounds.width)}x${Math.round(bounds.height)} 画布 ${width}x${height}`,
  );

  const internals = m as unknown as {
    motion: (group: string, index?: number) => Promise<boolean>;
    internalModel: {
      settings: { motions: Record<string, unknown[]> };
      coreModel: {
        setParameterValueById?: (id: string, v: number) => void;
        getParameterIndex?: (id: string) => number;
        _parameterIds?: string[];
        _parameterMinimumValues?: Float32Array;
        _parameterMaximumValues?: Float32Array;
      };
    };
  };

  const bridge: Live2dControl = {
    playMotion: (group, index) => {
      try {
        return Promise.resolve(internals.motion(group, index)).catch(() => false);
      } catch {
        return Promise.resolve(false);
      }
    },
    motionGroups: () => Object.keys(internals.internalModel.settings.motions ?? {}),
    setParam: (id, value) => {
      try {
        internals.internalModel.coreModel.setParameterValueById?.(id, value);
      } catch {
        /* 参数不存在时忽略 */
      }
    },
    hasParam: (id) => {
      try {
        const idx = internals.internalModel.coreModel.getParameterIndex?.(id);
        return typeof idx === 'number' && idx >= 0;
      } catch {
        return false;
      }
    },
    paramRange: (id) => {
      try {
        const core = internals.internalModel.coreModel;
        const ids = core._parameterIds;
        const min = core._parameterMinimumValues;
        const max = core._parameterMaximumValues;
        if (!ids || !min || !max) return null;
        const idx = ids.indexOf(id);
        if (idx < 0) return null;
        return { min: min[idx] ?? -1, max: max[idx] ?? 1 };
      } catch {
        return null;
      }
    },
  };

  const sess: Session = {
    dir,
    app,
    model,
    bridge,
    width,
    height,
    host: null,
    motionGroups: bridge.motionGroups(),
  };
  layout(sess, width, height);
  void bridge.playMotion('Idle');

  // 上下文丢失兜底：PIXI 不会自愈，重建整个会话
  app.view.addEventListener(
    'webglcontextlost',
    (ev) => {
      ev.preventDefault();
      log('warn', 'live2d', `${dir} WebGL 上下文丢失，丢弃会话等待重建`);
      if (session === sess) {
        session = null;
        creating = null;
        try {
          app.destroy(true);
        } catch {
          /* 忽略 */
        }
        sess.onLost?.();
      }
    },
    { once: true },
  );

  log('info', 'live2d', `${dir} 渲染器就绪（全局唯一会话）`);
  return sess;
}

async function ensureSession(dir: string, width: number, height: number): Promise<Session> {
  if (session && session.dir === dir) return session;
  if (session && session.dir !== dir) {
    // 换模型：旧会话丢弃
    try {
      session.model.destroy();
      session.app.destroy(true);
    } catch {
      /* 忽略 */
    }
    session = null;
  }
  if (!creating) {
    creating = createSession(dir, width, height)
      .then((s) => {
        session = s;
        creating = null;
        return s;
      })
      .catch((e) => {
        creating = null;
        throw e;
      });
  }
  return creating;
}

/** 把会话的 canvas 搬到指定容器，并按尺寸重排 */
function adopt(sess: Session, host: HTMLElement, width: number, height: number) {
  const canvas = sess.app.view;
  if (canvas.parentElement !== host) {
    host.appendChild(canvas);
  }
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
  if (sess.width !== width || sess.height !== height) {
    try {
      sess.app.renderer.resize(width, height);
      layout(sess, width, height);
    } catch {
      /* 忽略 */
    }
  }
  sess.host = host;
  live2dBridge.current = sess.bridge;
  sess.app.ticker.start();
  try {
    sess.app.render();
  } catch {
    /* 忽略 */
  }

  // 诊断：搬移后确认画布真的挂在页面上、尺寸没塌
  window.setTimeout(() => {
    try {
      const r = canvas.getBoundingClientRect();
      const st = sess.app.stage as unknown as { children?: unknown[] };
      log(
        'debug',
        'live2d',
        `搬移后：canvas 尺寸 ${Math.round(r.width)}x${Math.round(r.height)}` +
          ` 挂载=${canvas.isConnected} 父节点=${canvas.parentElement?.className || '-'}` +
          ` stage子节点=${st.children?.length ?? '?'} 会话=${sess.width}x${sess.height}` +
          ` ticker=${sess.app.ticker ? 'ok' : 'null'}`,
      );
    } catch (e) {
      log('warn', 'live2d', `诊断失败：${String(e)}`);
    }
  }, 400);
}

export function Live2dCanvas({ dir, manifest, width, height }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [err, setErr] = useState('');
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let disposed = false;
    let visibilityObserver: IntersectionObserver | null = null;

    void (async () => {
      try {
        setErr('');
        const sess = await ensureSession(dir, width, height);
        if (disposed || !hostRef.current) return;

        const host = hostRef.current;
        adopt(sess, host, width, height);
        // 上下文丢了就让这个组件重跑初始化（会重建会话）
        sess.onLost = () => {
          if (!disposed) setRetry((n) => n + 1);
        };

        // 标签页是 display:none 隐藏、组件保持挂载的（App 里用 visited 控制），
        // 所以「切回来」不会重跑 effect，必须靠可见性事件重新接管画布 ——
        // 否则画布还留在上一个已经卸载的容器里，这里就空着。
        if (typeof IntersectionObserver !== 'undefined') {
          const io = new IntersectionObserver((entries) => {
            for (const e2 of entries) {
              if (!e2.isIntersecting) continue;
              if (disposed || !hostRef.current) continue;
              adopt(sess, hostRef.current, width, height);
            }
          });
          io.observe(host);
          visibilityObserver = io;
        }
      } catch (e) {
        const last = (window as unknown as { __lastXhrUrl?: string }).__lastXhrUrl;
        const msg = e instanceof Error ? e.message : String(e);
        log('error', 'live2d', `${dir} 加载失败：${msg}${last ? ' @ ' + last : ''}`);
        if (!disposed) setErr(last ? `${msg} @ ${last}` : msg);
      }
    })();

    return () => {
      disposed = true;
      try {
        visibilityObserver?.disconnect();
      } catch {
        /* 忽略 */
      }
      // **不销毁会话**：切页/切标签只是搬走画布，
      // 上下文留着，回来时直接复用（这正是原来空白问题的根源）。
      if (session && session.host === hostRef.current) {
        try {
          session.app.ticker.stop();
        } catch {
          /* 忽略 */
        }
        session.host = null;
      }
      if (session?.onLost) session.onLost = undefined;
    };
  }, [dir, manifest, width, height, retry]);

  return (
    <div
      ref={hostRef}
      style={{ width, height, position: 'relative', pointerEvents: 'none' }}
      title={err ? i18nT('pet.live2dLoadFailed', { err }) : undefined}
    >
      {err && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 4,
            fontSize: 10,
            color: 'var(--err)',
            textAlign: 'center',
            padding: 6,
            background: 'rgba(255,255,255,0.9)',
            borderRadius: 6,
            overflow: 'auto',
          }}
        >
          <strong>{i18nT('pet.live2dModelFailed')}</strong>
          <span style={{ opacity: 0.85, wordBreak: 'break-all' }}>{err.slice(0, 220)}</span>
        </div>
      )}
    </div>
  );
}
