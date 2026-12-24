// 录音控制器：浏览器原生 MediaRecorder
// 说明：
// - 不分片（rec.start() 不带 timeslice）：Safari 对分片 mp4 的拼接兼容性差，整段在 stop 时一次产出更稳
// - 录音期间若切后台/锁屏：标记 backgrounded；若系统打断音轨或录音器报错：标记 aborted，并自动收尾保存已录部分
// - 尝试申请屏幕常亮（Wake Lock，iOS Safari 16.4+ 支持；不支持时靠界面提示用户保持亮屏）

export function pickMimeType() {
  if (!window.MediaRecorder) return '';
  const candidates = [
    'audio/mp4;codecs=mp4a.40.2',
    'audio/mp4',
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/ogg;codecs=opus',
  ];
  for (const m of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(m)) return m;
    } catch (e) {
      /* 忽略，继续尝试下一个 */
    }
  }
  return '';
}

export function extForMime(mime) {
  const m = String(mime || '').toLowerCase();
  if (m.includes('mp4')) return 'm4a';
  if (m.includes('webm')) return 'webm';
  if (m.includes('ogg')) return 'ogg';
  if (m.includes('mpeg')) return 'mp3';
  if (m.includes('wav')) return 'wav';
  if (m.includes('aac')) return 'aac';
  return 'audio';
}

export class Recorder {
  constructor() {
    this.active = false;
    this.recorder = null;
    this.stream = null;
    this.chunks = [];
    this.mime = '';
    this.startAt = 0;
    this.backgrounded = false;
    this.aborted = false;
    this.wakeLock = null;
    this._ended = true;
    this._pendingStopResolve = null;
    this._lastResult = null;
    /** 非用户点「停止」而被系统打断时的回调：function(result) */
    this.onAutoStop = null;
    this._onVisibility = this._onVisibility.bind(this);
  }

  get supported() {
    return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.MediaRecorder);
  }

  elapsed() {
    if (this.active) return (Date.now() - this.startAt) / 1000;
    // 被系统打断后录音器已收尾：计时停在最终时长，等待界面收尾
    return this._lastResult && this._ended ? this._lastResult.duration : 0;
  }

  async start() {
    if (this.active) throw new Error('正在录音中');
    if (!this.supported) {
      throw new Error(
        '当前浏览器不支持网页录音：请确认用 HTTPS 地址打开，且 iPhone 为 iOS 14.3 及以上的 Safari'
      );
    }

    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      const name = err && err.name;
      if (name === 'NotAllowedError' || name === 'SecurityError') {
        throw new Error('麦克风权限被拒绝：请在 iPhone「设置 → Safari 浏览器 → 麦克风」中允许，或点地址栏左侧权限按钮允许后重试');
      }
      if (name === 'NotFoundError') throw new Error('没有检测到可用的麦克风');
      throw new Error('无法打开麦克风：' + ((err && err.message) || name || '未知错误'));
    }

    const mime = pickMimeType();
    let rec;
    try {
      rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
    } catch (e) {
      try {
        rec = new MediaRecorder(stream);
      } catch (e2) {
        stream.getTracks().forEach((t) => t.stop());
        throw new Error('当前浏览器无法创建录音器');
      }
    }

    this.stream = stream;
    this.recorder = rec;
    this.mime = rec.mimeType || mime || 'audio/mp4';
    this.chunks = [];
    this.startAt = Date.now();
    this.backgrounded = false;
    this.aborted = false;
    this._ended = false;
    this._pendingStopResolve = null;
    this._lastResult = null;

    rec.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) this.chunks.push(e.data);
    };
    rec.onerror = () => {
      this.aborted = true;
      this._finishFromEvent();
    };
    rec.onstop = () => this._finalize();

    stream.getAudioTracks().forEach((t) => {
      t.onended = () => {
        // 系统打断（来电、切后台、锁屏回收等）会触发音轨 ended
        this.aborted = true;
        this._finishFromEvent();
      };
    });

    this.active = true;
    rec.start(); // 不分片，stop 时一次产出完整文件
    document.addEventListener('visibilitychange', this._onVisibility);
    this._requestWakeLock();
  }

  /** 由异常事件（音轨结束/录音器报错）触发收尾，不重复调用 stop */
  _finishFromEvent() {
    if (this._ended) return;
    const rec = this.recorder;
    try {
      if (rec && rec.state !== 'inactive') rec.stop();
      else this._finalize();
    } catch (e) {
      this._finalize();
    }
  }

  async _requestWakeLock() {
    try {
      if (navigator.wakeLock && navigator.wakeLock.request) {
        const lock = await navigator.wakeLock.request('screen');
        lock.addEventListener('release', () => {
          if (this.wakeLock === lock) this.wakeLock = null;
        });
        this.wakeLock = lock;
      }
    } catch (e) {
      /* 不支持或被拒绝则忽略，靠界面提示保持亮屏 */
    }
  }

  _onVisibility() {
    if (document.hidden && this.active) {
      // 切后台/锁屏：iOS 大概率会中断录音，先标记，最终以是否真的被打断为准
      this.backgrounded = true;
    } else if (!document.hidden && this.active && !this.wakeLock) {
      this._requestWakeLock();
    }
  }

  /**
   * 停止录音并返回结果：
   * { blob, mime, duration(秒), size(字节), backgrounded(期间切过后台), aborted(被系统打断/出错) }
   */
  stop() {
    return new Promise((resolve) => {
      if (this._ended) {
        resolve(this._lastResult || null);
        return;
      }
      this._pendingStopResolve = resolve;
      this.active = false;
      const rec = this.recorder;
      try {
        if (rec && rec.state !== 'inactive') rec.stop();
        else this._finalize();
      } catch (e) {
        this._finalize();
      }
    });
  }

  _finalize() {
    if (this._ended) return;
    this._ended = true;
    this.active = false;

    const duration = Math.max(1, Math.round((Date.now() - this.startAt) / 1000));
    const mime = this.mime || 'audio/mp4';
    const blob = new Blob(this.chunks, { type: mime });
    const result = {
      blob,
      mime,
      duration,
      size: blob.size,
      backgrounded: this.backgrounded,
      aborted: this.aborted,
    };
    this._lastResult = result;
    this.chunks = [];
    this._cleanup();

    const resolve = this._pendingStopResolve;
    this._pendingStopResolve = null;
    if (resolve) {
      resolve(result);
    } else if (typeof this.onAutoStop === 'function') {
      // 用户没有点停止：录音被系统打断（来电/切后台/锁屏回收等）或录音器报错，通知界面立即收尾保存
      setTimeout(() => {
        try {
          this.onAutoStop && this.onAutoStop(result);
        } catch (e) {
          /* 忽略回调异常 */
        }
      }, 0);
    }
  }

  _cleanup() {
    document.removeEventListener('visibilitychange', this._onVisibility);
    if (this.wakeLock) {
      try {
        this.wakeLock.release();
      } catch (e) {
        /* 忽略 */
      }
      this.wakeLock = null;
    }
    if (this.stream) {
      try {
        this.stream.getTracks().forEach((t) => {
          t.onended = null;
          t.stop();
        });
      } catch (e) {
        /* 忽略 */
      }
      this.stream = null;
    }
    this.recorder = null;
  }
}
