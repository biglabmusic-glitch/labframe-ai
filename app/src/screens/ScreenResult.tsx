import { useCallback, useEffect, useRef, useState } from 'react';
import { Screen } from '../components/Screen';
import { Card } from '../components/primitives/Card';
import { Pill } from '../components/primitives/Pill';
import { Tag } from '../components/primitives/Tag';
import {
  IconDownload,
  IconHome,
  IconPlus,
  IconShare,
  IconSpark,
  IconTooth,
} from '../components/primitives/icons';
import { useApp } from '../state/AppContext';
import { useMainButton } from '../telegram/useMainButton';
import { useBackButton } from '../telegram/useBackButton';
import { useRouter } from '../router/Router';
import type { FormatId } from '../state/types';
import { WebApp } from '../telegram/webapp';
import { api, isBackendReady } from '../api/client';
import { BrandedResult, canvasToBlob } from '../components/BrandedResult';
import { initialResult, releaseCompletedJob } from '../lib/completed-job';

const FORMAT_TABS: FormatId[] = ['1x1', '4x5', '9x16'];
const FORMAT_LABEL: Record<FormatId, string> = {
  '1x1': '1:1',
  '4x5': '4:5',
  '9x16': '9:16',
};

export function ScreenResult() {
  const { user, draft, brand, resetDraft, addToHistory } = useApp();
  const { reset, back } = useRouter();
  const [{ id: jobId, job: completed }] = useState(() => initialResult(user.telegramId));
  const [tab, setTab] = useState<FormatId>(draft.format ?? '1x1');
  const [resultUrl, setResultUrl] = useState(completed?.resultUrl ?? null);
  const [caption, setCaption] = useState<{ main: string; hashtags: string[] } | null>(completed?.caption ?? null);
  const [canvas, setCanvas] = useState<HTMLCanvasElement | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [loadFailed, setLoadFailed] = useState(false);
  const [downloadError, setDownloadError] = useState(false);
  const [localFile, setLocalFile] = useState<string | null>(null);
  const onImageError = useCallback(() => setLoadFailed(true), []);
  const [regenLoading, setRegenLoading] = useState(false);
  const [feedback, setFeedback] = useState<'liked' | 'disliked' | null>(null);
  const actionLink = useRef<{ url: string; refreshed: number } | null>(null);
  const active = useRef<AbortController | null>(null);

  useEffect(() => {
    releaseCompletedJob(completed);
    if (!isBackendReady()) return;
    if (!jobId) { setLoadFailed(true); return; }
    const controller = new AbortController();
    const { signal } = controller;
    active.current = controller;
    (async () => {
      // A successful poll already contains the signed image and caption.
      // History and explicit retries only read the same job by ID.
      const j = !attempt && completed ? completed : await api.getJob(jobId, signal);
      if (signal.aborted) return;
      if (j.id !== jobId || j.status !== 'done' || !j.resultUrl) throw new Error('result_unavailable');
      actionLink.current = { url: j.resultUrl, refreshed: Date.now() };
      setResultUrl(j.resultUrl);
      setCaption(j.caption ?? null);
      if (completed && draft.style && draft.format) {
        addToHistory({
          id: jobId,
          style: draft.style,
          format: draft.format,
          workType: draft.workType,
          createdAt: Date.now(),
          thumbBg: 'var(--c-card-dd)',
          dark: draft.style === 'dark',
          resultUrl: j.resultUrl,
          captionMain: j.caption?.main,
        });
      }
    })().catch(() => { if (!signal.aborted) setLoadFailed(true); });
    return () => { controller.abort(); };
  }, [jobId, completed, attempt, draft.style, draft.format, draft.workType, addToHistory]);

  // Signed links last one hour. Renew only for an action that needs the link,
  // without replacing the image already rendered at its original resolution.
  async function currentLink() {
    const signal = active.current?.signal;
    if (!jobId || !signal || signal.aborted) throw new Error('result_unavailable');
    const link = actionLink.current;
    if (link && Date.now() - link.refreshed < 30 * 60_000) return link.url;
    const job = await api.getJob(jobId, signal);
    if (signal.aborted || job.id !== jobId || job.status !== 'done' || !job.resultUrl) throw new Error('result_unavailable');
    actionLink.current = { url: job.resultUrl, refreshed: Date.now() };
    return job.resultUrl;
  }

  useEffect(() => () => { if (localFile) URL.revokeObjectURL(localFile); }, [localFile]);

  function retryResult() {
    setLoadFailed(false);
    setDownloadError(false);
    setLocalFile(null);
    setCanvas(null);
    setResultUrl(null);
    setAttempt((n) => n + 1);
  }

  const regenHashtags = async () => {
    if (!jobId || regenLoading) return;
    WebApp?.HapticFeedback?.impactOccurred?.('light');
    setRegenLoading(true);
    try {
      const { hashtags } = await api.regenHashtags(jobId);
      setCaption((c) => ({ main: c?.main ?? '', hashtags }));
    } catch {
      // silently — кнопку можно будет нажать ещё раз
    } finally {
      setRegenLoading(false);
    }
  };

  const signed = draft.branding === 'name' && Boolean((brand.masterName || brand.labName || '').trim());
  const ready = Boolean(canvas && !loadFailed);

  async function openOriginal() {
    setDownloadError(false);
    try { WebApp.openLink(await currentLink()); }
    catch { setDownloadError(true); }
  }

  async function download() {
    if (!canvas || !ready) return;
    if (!signed) return openOriginal(); // Logo is already in the original server file.
    setDownloadError(false);
    try {
      // Telegram.openLink rejects blob: links. Preserve the local signature
      // and avoid a second round of JPEG compression.
      const blob = await canvasToBlob(canvas, 'image/png');
      if (active.current?.signal.aborted) return;
      if (!blob) throw new Error('export_failed');
      const name = 'LabFrame.png';
      if (typeof File === 'function' && navigator.canShare && navigator.share) {
        const files = [new File([blob], name, { type: blob.type })];
        try {
          if (navigator.canShare({ files })) { await navigator.share({ files }); return; }
        } catch (error) {
          if (error instanceof DOMException && error.name === 'AbortError') return;
        }
      }
      if (active.current?.signal.aborted) return;
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      setLocalFile(link.href);
      link.download = name;
      document.body.appendChild(link);
      try { link.click(); } finally { link.remove(); }
    } catch { setDownloadError(true); }
  }

  useBackButton(back);
  useMainButton(loadFailed ? {
    text: jobId ? 'Загрузить результат' : 'На главную',
    onClick: jobId ? retryResult : () => reset('home'),
  } : {
    text: ready ? '⬇ Скачать пост' : 'Загружаем результат…',
    enabled: ready,
    onClick: download,
  });

  const sendFeedback = async (v: 'liked' | 'disliked') => {
    if (!jobId || feedback === v) return;
    WebApp?.HapticFeedback?.impactOccurred?.('light');
    setFeedback(v);
    try { await api.jobFeedback(jobId, v); }
    catch { /* визуально оставляем выбор; на сервере можно повторить позже */ }
  };

  const onShare = async () => {
    if (!ready) return;
    WebApp?.HapticFeedback?.impactOccurred?.('light');
    setDownloadError(false);
    try {
      const url = `https://t.me/share/url?url=${encodeURIComponent(await currentLink())}&text=${encodeURIComponent(caption?.main ?? '')}`;
      WebApp.openTelegramLink(url);
    } catch { setDownloadError(true); }
  };

  if (loadFailed) {
    return <Screen>
      <div role="alert" style={{ padding: '22px 18px' }}>
        <h2>Не удалось загрузить результат</h2>
        <p>{jobId
          ? 'Проверьте соединение и загрузите эту же работу. Повторная обработка и списание не нужны.'
          : 'Откройте работу из истории на главном экране.'}</p>
        {jobId && <button type="button" onClick={() => reset('home')} style={{
          color: 'var(--c-on-dark)', background: 'transparent', border: '1px solid var(--c-line)',
          font: 'inherit', borderRadius: 'var(--r-md)', minHeight: 48, width: '100%',
        }}>К истории работ</button>}
      </div>
    </Screen>;
  }

  return (
    <Screen>
      <div
        style={{
          padding: '14px 22px 14px',
          display: 'flex',
          gap: 6,
          alignItems: 'center',
          flexWrap: 'wrap',
        }}
      >
        {FORMAT_TABS.map((t) => (
          <Pill
            key={t}
            size="sm"
            kind={tab === t ? 'accent' : 'ghost'}
            onClick={() => setTab(t)}
          >
            {FORMAT_LABEL[t]}
          </Pill>
        ))}
        <div style={{ flex: 1 }} />
      </div>

      <div style={{ padding: '0 16px 14px' }}>
        <div style={{ position: 'relative', borderRadius: 24, overflow: 'hidden' }}>
          <div
            style={{
              width: '100%',
              // height фикс только для пустого state (пока картинка ещё грузится).
              // Когда есть resultUrl — высоту задаёт canvas (он сам в правильном aspect ratio).
              ...(resultUrl ? {} : { height: 300 }),
              background: resultUrl
                ? 'transparent'
                : draft.style === 'clean'
                  ? '#F4F6FB'
                  : draft.style === 'soft'
                  ? 'linear-gradient(135deg,#D6EEF3 0%,#EFF3FF 100%)'
                  : 'var(--c-bg)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color:
                draft.style === 'dark'
                  ? 'rgba(239,243,255,0.85)'
                  : 'rgba(15,18,33,0.6)',
              overflow: 'hidden',
              position: 'relative',
            }}
          >
            {resultUrl ? (
              // Подпись добавляем на canvas, логотип уже нанесён на сервере.
              <BrandedResult
                src={resultUrl}
                brand={brand}
                branding={draft.branding ?? 'none'}
                styleId={draft.style}
                onReady={setCanvas}
                onError={onImageError}
              />
            ) : !isBackendReady() && draft.photo?.url ? (
              <img
                src={draft.photo.url}
                alt="result"
                style={{ width: '100%', height: '100%', objectFit: 'cover' }}
              />
            ) : (
              <IconTooth size={120} />
            )}
          </div>
          <div
            style={{
              position: 'absolute',
              top: 12,
              left: 12,
              padding: '4px 10px',
              background: 'rgba(15,18,33,0.72)',
              borderRadius: 999,
              fontSize: 10,
              fontWeight: 500,
              color: 'var(--c-on-dark)',
              display: 'flex',
              alignItems: 'center',
              gap: 4,
            }}
          >
            <IconSpark size={10} color="var(--c-accent)" />
            {draft.style === 'clean'
              ? 'Clean White'
              : draft.style === 'soft'
              ? 'Soft Studio'
              : 'Premium Dark'}
          </div>
        </div>
      </div>

      {/* Фидбэк-плашка: в тестовом режиме спрашиваем юзера как ему результат.
          Это сигнал для AI-агента — он будет копить такие оценки и подстраиваться. */}
      {ready && jobId && (
        <div style={{ padding: '0 16px 12px' }}>
          <Card
            kind="dark"
            pad={14}
            radius={20}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              background: feedback ? 'rgba(147,213,225,0.08)' : 'var(--c-card-d)',
              border: '1px solid var(--c-line)',
            }}
          >
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>
                {feedback === 'liked'
                  ? 'Спасибо! AI запомнит этот вариант.'
                  : feedback === 'disliked'
                  ? 'Понял, в следующий раз сделаю иначе.'
                  : 'Как вам результат?'}
              </div>
              {!feedback && (
                <div style={{ fontSize: 11.5, color: 'var(--c-on-dark-2)', marginTop: 2 }}>
                  Мы в beta — оценка помогает AI учиться под ваш стиль.
                </div>
              )}
            </div>
            <button
              type="button"
              onClick={() => sendFeedback('liked')}
              aria-label="нравится"
              style={{
                width: 40, height: 40, borderRadius: 999, cursor: 'pointer',
                border: '1px solid var(--c-line)',
                background: feedback === 'liked' ? 'var(--c-accent)' : 'rgba(239,243,255,0.04)',
                color: feedback === 'liked' ? 'var(--c-ink)' : 'var(--c-on-dark)',
                fontSize: 18, display: 'flex', alignItems: 'center', justifyContent: 'center',
              }}
            >👍</button>
            <button
              type="button"
              onClick={() => sendFeedback('disliked')}
              aria-label="не нравится"
              style={{
                width: 40, height: 40, borderRadius: 999, cursor: 'pointer',
                border: '1px solid var(--c-line)',
                background: feedback === 'disliked' ? '#F4B19A' : 'rgba(239,243,255,0.04)',
                color: feedback === 'disliked' ? 'var(--c-ink)' : 'var(--c-on-dark)',
                fontSize: 18, display: 'flex', alignItems: 'center', justifyContent: 'center',
              }}
            >👎</button>
          </Card>
        </div>
      )}

      {draft.textType !== 'none' && (caption || !isBackendReady()) && (
        <div style={{ padding: '0 16px 12px' }}>
          <Card kind="dark" pad={16} radius={22}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                marginBottom: 10,
              }}
            >
              <div
                className="mono"
                style={{
                  fontSize: 10,
                  letterSpacing: 0.6,
                  color: 'var(--c-on-dark-3)',
                }}
              >
                ТЕКСТ К ПОСТУ ·{' '}
                {draft.textType === 'short'
                  ? 'КОРОТКИЙ'
                  : draft.textType === 'tech'
                  ? 'ТЕХНИЧЕСКИЙ'
                  : 'ПРОДАЮЩИЙ'}
              </div>
            </div>
            <p style={{ margin: 0, fontSize: 13, lineHeight: 1.5, color: 'var(--c-on-dark)' }}>
              {caption?.main ??
                'В таких работах важна не только форма, но и ощущение естественности: мягкий переход оттенков, правильная текстура и живая игра света помогают реставрации выглядеть гармонично в улыбке.'}
            </p>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 12 }}>
              {(caption?.hashtags?.length ? caption.hashtags : brand.hashtags).slice(0, 12).map((t) => (
                <Tag key={t} kind="ghost" style={{ fontSize: 10.5 }}>
                  {t}
                </Tag>
              ))}
            </div>
            <button
              type="button"
              onClick={regenHashtags}
              disabled={!jobId || regenLoading}
              style={{
                marginTop: 12,
                padding: '8px 14px',
                borderRadius: 999,
                border: '1px solid rgba(147,213,225,0.35)',
                background: 'rgba(147,213,225,0.1)',
                color: 'var(--c-accent)',
                fontSize: 11.5,
                fontWeight: 600,
                letterSpacing: -0.1,
                cursor: jobId && !regenLoading ? 'pointer' : 'default',
                opacity: jobId ? 1 : 0.4,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
              }}
            >
              {regenLoading ? '⏳ генерируем…' : '✨ Хэштеги под мой бренд'}
            </button>
          </Card>
        </div>
      )}

      <div
        style={{
          padding: '0 16px 14px',
          display: 'grid',
          gridTemplateColumns: '1fr 1fr 1fr',
          gap: 8,
        }}
      >
        <Card
          kind="ghost"
          pad={10}
          radius={16}
          onClick={onShare}
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 6,
            opacity: ready ? 1 : 0.5,
            pointerEvents: ready ? 'auto' : 'none',
          }}
        >
          <IconShare size={18} color="var(--c-accent)" />
          <span style={{ fontSize: 12, fontWeight: 500 }}>Поделиться</span>
        </Card>
        <Card
          kind="ghost"
          pad={10}
          radius={16}
          onClick={() => { resetDraft(); reset('home'); }}
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 6,
          }}
        >
          <IconHome size={18} color="var(--c-accent)" />
          <span style={{ fontSize: 12, fontWeight: 500 }}>На главную</span>
        </Card>
        <Card
          kind="ghost"
          pad={10}
          radius={16}
          onClick={() => { resetDraft(); reset('upload'); }}
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 6,
          }}
        >
          <IconPlus size={18} color="var(--c-accent)" />
          <span style={{ fontSize: 12, fontWeight: 500 }}>Новый пост</span>
        </Card>
      </div>

      <div style={{ padding: '0 16px 8px' }}>
        {downloadError && <p role="alert">Не удалось открыть файл. Проверьте соединение и попробуйте ещё раз.</p>}
        {localFile && <a download="LabFrame.png" href={localFile} style={{ color: 'var(--c-accent)' }}>
          Сохранить PNG с подписью
        </a>}
        {signed && (localFile || downloadError) && <button type="button" className="main-action-button" onClick={openOriginal}>
          Открыть оригинал без подписи
        </button>}
        {!localFile && !downloadError && <Pill size="md" kind="dark" icon={<IconDownload size={14} />}>
          Скачивание управляется кнопкой Telegram снизу
        </Pill>}
      </div>
    </Screen>
  );
}
