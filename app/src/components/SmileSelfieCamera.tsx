import { useEffect, useRef, useState } from 'react';

interface Props {
  onCapture: (file: File) => void;
  onClose: () => void;
}

/** Both the preview and the photo use the front camera's unreflected video frame. */
export function SmileSelfieCamera({ onCapture, onClose }: Props) {
  const video = useRef<HTMLVideoElement>(null);
  const nativeCamera = useRef<HTMLInputElement>(null);
  const session = useRef<AbortController | null>(null);
  const [ready, setReady] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    session.current = controller;
    const player = video.current!;
    let stream: MediaStream | undefined;
    const stop = () => {
      controller.abort();
      stream?.getTracks().forEach((track) => track.stop());
      if (player.srcObject === stream) player.srcObject = null;
    };
    const interrupted = () => {
      stop();
      setReady(false);
      setError('Камера остановлена. Закройте её и откройте снова или выберите фотографию.');
    };
    const visibility = () => { if (document.hidden) interrupted(); };
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pagehide', interrupted);
    void (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { facingMode: { ideal: 'user' }, width: { ideal: 1600 }, height: { ideal: 1200 } },
        });
        if (controller.signal.aborted) { stop(); return; }
        stream.getVideoTracks()[0]?.addEventListener('ended', interrupted, { once: true, signal: controller.signal });
        player.srcObject = stream;
        await player.play();
        if (!controller.signal.aborted && player.videoWidth && player.videoHeight) setReady(true);
      } catch {
        if (controller.signal.aborted) return;
        stop();
        setReady(false);
        setError('Камера недоступна. Разрешите доступ в настройках Telegram или выберите готовое фото.');
      }
    })();
    return () => {
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('pagehide', interrupted);
      stop();
    };
  }, []);

  async function capture() {
    const player = video.current, signal = session.current?.signal;
    if (!player || !signal || signal.aborted || !ready || saving || !player.videoWidth || !player.videoHeight) return;
    setSaving(true);
    try {
      const canvas = document.createElement('canvas');
      const scale = Math.min(1, 1600 / Math.max(player.videoWidth, player.videoHeight));
      canvas.width = Math.round(player.videoWidth * scale);
      canvas.height = Math.round(player.videoHeight * scale);
      const ctx = canvas.getContext('2d');
      if (!ctx) throw Error();
      ctx.drawImage(player, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (signal.aborted) return;
      if (!blob) throw Error();
      onCapture(new File([blob], 'smile.png', { type: 'image/png' }));
    } catch {
      if (!signal.aborted) {
        setSaving(false);
        setError('Не удалось сохранить кадр. Попробуйте ещё раз или выберите фотографию.');
      }
    }
  }

  return <div className="smile-selfie">
    <video ref={video} autoPlay muted playsInline aria-label="Фронтальная камера"
      onPlaying={(event) => {
        if (session.current && !session.current.signal.aborted && event.currentTarget.videoWidth > 0) setReady(true);
      }} />
    {!ready && !error && <p role="status" className="smile-hint">Открываем фронтальную камеру…</p>}
    {error && <p role="alert" className="smile-hint">{error}</p>}
    {error && !ready ? <>
      <input ref={nativeCamera} type="file" accept="image/*" capture="user" hidden onChange={(event) => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (file) onCapture(file);
      }} />
      <button type="button" className="smile-secondary" onClick={() => nativeCamera.current?.click()}>Открыть системную камеру</button>
    </> : <button type="button" className="smile-primary" disabled={!ready || saving} onClick={() => void capture()}>Снять фото</button>}
    <button type="button" className="smile-text-button" onClick={onClose}>Закрыть камеру</button>
  </div>;
}
