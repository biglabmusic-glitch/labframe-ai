import { useCallback, useEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { Screen } from '../components/Screen';
import { SmileCropBoundary } from '../components/SmileCropBoundary';
import { SmileSelfieCamera } from '../components/SmileSelfieCamera';
import { SmileProgress } from '../components/SmileProgress';
import { StepBadge } from '../components/StepBadge';
import { api } from '../api/client';
import { pluralGenerations } from '../lib/plans';
import type { PreparedSmileCrop } from '../lib/smile-crop';
import { locateManualSmileCrop, type SmileCropPoint } from '../lib/smile-crop-geometry';
import {
  deleteSmileLocalSource, isSmileCropJob, loadSmileLocalSource,
  markSmileCropJob, saveSmileLocalSource,
} from '../lib/smile-local-source';
import { useApp } from '../state/AppContext';
import { useRouter } from '../router/Router';
import { getStartParam, WebApp } from '../telegram/webapp';
import { smileResultId } from '../lib/smile-job-id';
import { useBackButton } from '../telegram/useBackButton';
import { useMainButton } from '../telegram/useMainButton';
import {
  UPPER_TEETH, SMILE_SHADES, uploadTelegramFrame, sendExistingPortrait, deleteSmileJob, downloadSmilePng, generateSmilePreview, getSmileJobStatus, latestSmileJob, loadSmileResultBlob,
  isSmilePreviewReady, normalizeSmilePhoto, prepareSmileJob, readSmileJobId,
  rememberSmileJobId, smileErrorMessage, SmilePreviewError, uploadSmilePng,
  type NormalizedSmilePhoto, type SmileJobStatus, type SmileSettings, type SmileShade, type SmileShape, type SmileRehabilitationMode,
} from '../lib/smile-preview';
import '../styles/smile-preview.css';

type Photo = NormalizedSmilePhoto & { url: string };
type Phase = 'editing' | 'uploading' | 'processing' | 'pending' | 'prepared' | 'done' | 'failed';
type LocalSource = { jobId: string; photo: NormalizedSmilePhoto; crop: PreparedSmileCrop };
const POLL_LIMIT_MS = 12 * 60_000;
const PROGRESS_STAGES = ['Подготовка и загрузка', 'Обработка улыбки', 'Сохранение результата'];
const FORM_STEPS = [
  { title: 'Фото улыбки', hint: 'Сделайте селфи или выберите фото. Улыбку на лице найдём автоматически.' },
  { title: 'Настройки улыбки', hint: 'Начните с естественной улыбки в оттенке A1 или настройте свой вариант.' },
  { title: 'Проверка и запуск', hint: 'Проверьте настройки и фрагмент улыбки, затем создайте примерку.' },
];
const MODES: Array<{ id: SmileRehabilitationMode; label: string; description: string }> = [
  { id: 'total', label: 'Тотальная реабилитация', description: 'Все видимые зубы сверху и снизу' },
  { id: 'front', label: 'Фронтальная реабилитация', description: 'От клыка до клыка на обеих челюстях' },
];
const SHAPES: Array<{ id: SmileShape; label: string }> = [
  { id: 'natural', label: 'Естественная улыбка' },
  { id: 'original', label: 'Исходная' }, { id: 'square', label: 'Квадратная' },
  { id: 'triangular', label: 'Треугольная' }, { id: 'rounded', label: 'Округлая' },
];
const SHADE_COLORS = [
  '#fcfbf3', '#f8f6e9', '#f4efdb', '#eee7cc', '#eee5cd', '#e7d7b8', '#ddc8a0', '#d4bb90', '#c8ac80',
  '#f0ebd8', '#e8dfbd', '#ddcda2', '#d2be88', '#e1ddce', '#d1cbb9', '#bdb6a1', '#a7a18b', '#dfd5c3', '#d1c3ac', '#c4b69c',
];

function FormSection({ step, title, hint, children }: { step: string; title: string; hint?: string; children: ReactNode }) {
  return <section className="smile-section" aria-label={title}>
    <div className="smile-section-heading"><span className="smile-step mono">{step}</span><h2>{title}</h2></div>
    {hint && <p className="smile-hint">{hint}</p>}
    {children}
  </section>;
}

function ShapeGlyph({ shape }: { shape: SmileShape }) {
  const paths: Record<SmileShape, string> = {
    natural: 'M13 8Q23 4 32 8L34 31Q34 38 28 39L16 38Q10 37 10 30Z',
    original: 'M13 8Q23 4 32 8L34 33Q32 39 24 38L14 39Q9 37 10 30Z',
    square: 'M12 8Q22 4 33 8L34 35Q34 39 29 39H14Q10 39 10 35Z',
    triangular: 'M17 7Q23 4 29 7L36 35Q36 39 31 39H13Q8 39 9 35Z',
    rounded: 'M13 9Q23 3 32 9Q38 22 33 34Q23 44 12 34Q7 22 13 9Z',
  };
  return <svg viewBox="0 0 46 46" width="44" height="44" aria-hidden="true"><path d={paths[shape]} fill="currentColor" /><path d="M16 14Q20 10 26 11" fill="none" stroke="var(--c-bg)" strokeOpacity=".12" strokeWidth="2" strokeLinecap="round" /></svg>;
}

function CropPreview({ crop, url }: { crop: PreparedSmileCrop; url: string }) {
  return <svg className="smile-crop-preview smile-crop-contour" viewBox={`0 0 ${crop.width} ${crop.height}`}
    role="img" aria-label="Фрагмент для AI с контуром разрешённой области изменения">
    <image href={url} width={crop.width} height={crop.height} />
    <polygon points={crop.polygon.map((p) => `${p.x},${p.y}`).join(' ')}
      fill="rgba(147,213,225,.10)" stroke="#93d5e1" strokeWidth="2" vectorEffect="non-scaling-stroke" />
  </svg>;
}

function QualityHints({ hints }: { hints?: readonly string[] }) {
  if (!hints?.length) return null;
  return <aside className="smile-quality-hints" aria-label="Рекомендации по фотографии">
    {hints.map((hint) => <p key={hint}>{hint}</p>)}
    <p className="smile-micro">Это подсказка по снимку. Можно продолжить с этим фото.</p>
  </aside>;
}

function cropErrorMessage(error: unknown): string {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
  if (code === 'multiple_faces') return 'На фото несколько лиц. Выберите отдельный портрет человека с открытой улыбкой.';
  if (code === 'no_face') return 'Не удалось распознать лицо. Выберите портрет с открытой улыбкой или укажите область на снимке рта.';
  if (code === 'mouth_closed') return 'Зубы почти не видны. Выберите фото с открытой улыбкой.';
  if (code === 'mouth_too_small') return 'Улыбка слишком мелкая. Поднесите камеру ближе и переснимите или выберите более крупный портрет.';
  if (code === 'output_dimensions') return 'Размер ответа не совпал с фрагментом улыбки. Вклейка остановлена; исходное фото сохранено.';
  return 'Не удалось подготовить фрагмент улыбки на этом устройстве. Повторите определение области или выберите другое фото.';
}

function PortraitPermission({checked,onChange}:{checked:boolean;onChange:(value:boolean)=>void}) {
  return <>
    <label className="smile-consent"><input type="checkbox" checked={checked} onChange={event=>onChange(event.target.checked)} />
      <span><strong>Прислать полное фото в Telegram</strong><br />
        Разрешаю LabFrame временно обработать весь кадр на сервере за рубежом и прислать результат в мой личный чат с ботом. Для фото пациента у меня есть его письменное согласие на эти действия.</span>
    </label>
    <p className="smile-micro">AI получит только область улыбки. Копия полного фото останется в чате, пока вы её не удалите.</p>
  </>;
}

export function ScreenSmilePreview({ active = true }: { active?: boolean } = {}) {
  const { user, balanceLoaded, setUser } = useApp();
  const { history, back, reset, push } = useRouter();
  const leaveStudio = useCallback(() => history.length > 1 ? back() : reset('home'), [history.length, back, reset]);

  const [photo, setPhoto] = useState<Photo | null>(null);
  const [cameraOpen, setCameraOpen] = useState(false);
  const [formStep, setFormStep] = useState(0);
  const stepHeading = useRef<HTMLHeadingElement>(null);
  const [normalizing, setNormalizing] = useState(false);
  const [photoProgress, setPhotoProgress] = useState(0);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [finishing, setFinishing] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [processingStage, setProcessingStage] = useState<'submitting' | 'processing'>('submitting');
  const [photoKind, setPhotoKind] = useState<'portrait' | 'cropped'>('portrait');
  const [manualBoundary, setManualBoundary] = useState<SmileCropPoint[] | null>(null);
  const [boundaryDraft, setBoundaryDraft] = useState<SmileCropPoint[] | null>(null);
  const [boundaryView, setBoundaryView] = useState<PreparedSmileCrop['region'] | null>(null);
  const [mode, setMode] = useState<SmileRehabilitationMode>('total');
  const [shade, setShade] = useState<SmileShade>('A1');
  const [shape, setShape] = useState<SmileShape>('natural');
  const [translucency, setTranslucency] = useState<SmileSettings['translucency']>('natural');
  const [imageResolution, setImageResolution] = useState<'1K' | '2K'>('2K');
  const [zenithMode, setZenithMode] = useState<SmileSettings['zenithMode']>('preserve');
  const [zenithInstruction, setZenithInstruction] = useState('');
  const [crop, setCrop] = useState<PreparedSmileCrop | null>(null);
  const [cropPreviewUrl, setCropPreviewUrl] = useState('');
  const [cropState, setCropState] = useState<'idle' | 'loading' | 'ready' | 'failed'>('idle');
  const [cropNote, setCropNote] = useState('');
  const [cropAttempt, setCropAttempt] = useState(0);
  const [consent, setConsent] = useState(false);
  const [sendPhoto, setSendPhoto] = useState(false);
  const [postConsent,setPostConsent]=useState(false);
  const [portraitEnabled,setPortraitEnabled]=useState(false);
  const [portraitStatus,setPortraitStatus]=useState('');
  const sendingFull=useRef(false);
  const [background, setBackground] = useState(false);
  const [jobId, setJobId] = useState(() => smileResultId(getStartParam()) ?? readSmileJobId(user.telegramId, user.canSmilePreview));
  const [recent, setRecent] = useState<{id:string; processing:boolean} | null>(null);
  const [billing, setBilling] = useState<SmileJobStatus['billing']>();
  const [phase, setPhase] = useState<Phase>(() => jobId ? 'processing' : 'editing');
  const [resultImage, setResultImage] = useState<{ blob: Blob; url: string } | null>(null);
  const resultUrl = resultImage?.url ?? '';
  const [cropOnlyResult, setCropOnlyResult] = useState(false);
  const [localSourceSaved, setLocalSourceSaved] = useState(true);
  const [error, setError] = useState('');
  const [comparison, setComparison] = useState(50);
  const [downloading, setDownloading] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const submitController = useRef<AbortController | null>(null);
  const normalizingRevision = useRef(0);
  const cropRevision = useRef(0);
  const advanceAfterCrop = useRef(false);
  const activeSource = useRef<LocalSource | null>(null);
  const submitting = useRef(false);
  const allowed = Boolean(user.canSmilePreview || jobId) && isSmilePreviewReady();
  const [receiptCost, setReceiptCost] = useState<number>();
  const gift = Boolean(user.smileGiftAvailable && user.smileGenerationCost);
  const smileCost = gift ? 0 : user.smileGenerationCost;
  const priceLabel = gift ? 'Бесплатно' : smileCost ? `${smileCost} ${pluralGenerations(smileCost)}` : '';
  const needsBalance = smileCost !== undefined && user.credits < smileCost;
  const busy = phase === 'uploading' || phase === 'processing';
  const editing = phase === 'editing';
  const contactInInstruction = zenithMode === 'allow' && /@|https?:|www\.|(?:\d[\s()+-]*){7}/i.test(zenithInstruction);
  const canGenerate = !contactInInstruction && allowed && Boolean(user.canSmilePreview) && !needsBalance && editing && !normalizing && !deleting && cropState === 'ready' &&
    Boolean(photo && crop && consent) && (zenithMode === 'preserve' || Boolean(zenithInstruction.trim()));
  let validDraft = false;
  if (photo && boundaryDraft && photoKind === 'cropped') {
    try { locateManualSmileCrop(photo.width, photo.height, boundaryDraft); validDraft = true; } catch { /* editor displays guidance */ }
  }
  const canContinue = !contactInInstruction && !cameraOpen && !normalizing && !deleting && (formStep === 0 ? Boolean(photo && cropState !== 'loading' && ((crop && cropState === 'ready') || validDraft)) :
    formStep === 1 ? zenithMode === 'preserve' || Boolean(zenithInstruction.trim()) : true);
  useEffect(() => {
    if (phase !== 'uploading' || !WebApp?.isVersionAtLeast?.('6.2')) return;
    WebApp.enableClosingConfirmation?.();
    return () => { WebApp.disableClosingConfirmation?.(); };
  }, [phase]);
  const goBack = useCallback(() => {
    if (phase === 'uploading') { setError('Дождитесь окончания загрузки, затем можно закрыть приложение.'); return; }
    if (cameraOpen) setCameraOpen(false);
    else if (editing && formStep > 0) setFormStep((step) => step - 1);
    else leaveStudio();
  }, [cameraOpen, editing, formStep, leaveStudio, phase]);
  useBackButton(active ? goBack : null);
  useMainButton(active && balanceLoaded && allowed && editing && !cameraOpen ? {
    text: formStep === FORM_STEPS.length - 1
      ? (needsBalance ? 'Пополнить баланс' : gift ? 'Создать бесплатно' : priceLabel ? `Создать примерку · ${priceLabel}` : 'Создать примерку')
      : normalizing ? 'Подготавливаем фото…' :
      formStep === 0 && cropState === 'loading' ? 'Подготавливаем область…' : 'Далее',
    enabled: formStep === FORM_STEPS.length - 1 ? canGenerate || needsBalance : canContinue,
    progress: normalizing || (formStep === 0 && cropState === 'loading'),
    onClick: () => {
      if (formStep === FORM_STEPS.length - 1) {
        if (needsBalance) push('pricing');
        else void generate();
        return;
      }
      if (!canContinue) return;
      if (formStep === 0 && photoKind === 'cropped' && !crop && boundaryDraft) {
        advanceAfterCrop.current = true;
        setManualBoundary([...boundaryDraft]);
        setCropState('loading');
      } else {
        setFormStep(Math.min(FORM_STEPS.length - 1, formStep + 1));
      }
    },
  } : active && phase === 'done' && resultImage ? {
    text: cropOnlyResult ? 'Скачать фрагмент PNG' : 'Скачать примерку PNG',
    enabled: !downloading && !deleting,
    progress: downloading,
    onClick: () => void download(),
  } : null);

  useEffect(() => {
    if (!active || (!editing && phase !== 'done')) return;
    window.scrollTo({ top: 0, behavior: 'auto' });
    stepHeading.current?.focus({ preventScroll: true });
  }, [formStep, editing, phase, active]);

  useEffect(() => {
    if (!active || !allowed || !editing || photoKind !== 'portrait') return;
    const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
    if (connection?.saveData) return;
    // The SDK retries on actual selection if an opportunistic warmup failed.
    void import('../lib/smile-crop').then((m) => m.warmSmileDetector()).catch(() => {});
  }, [active, allowed, editing, photoKind]);

  useEffect(() => {
    if (!busy) return;
    const start = Date.now();
    setElapsed(0);
    const timer = setInterval(() => setElapsed(Math.floor((Date.now() - start) / 1000)), 1000);
    return () => clearInterval(timer);
  }, [busy]);

  useEffect(() => () => { if (photo) URL.revokeObjectURL(photo.url); }, [photo]);
  useEffect(() => () => { if (cropPreviewUrl) URL.revokeObjectURL(cropPreviewUrl); }, [cropPreviewUrl]);
  useEffect(() => () => { if (resultUrl) URL.revokeObjectURL(resultUrl); }, [resultUrl]);
  useEffect(() => () => { normalizingRevision.current++; submitController.current?.abort(); }, []);

  useEffect(() => {
    if (!active || !editing || !user.canSmilePreview || jobId || photo || !user.telegramId) return;
    const controller = new AbortController();
    setRecent(null);
    void latestSmileJob(controller.signal).then(result => {
      if (!controller.signal.aborted && result.jobId) setRecent({id:result.jobId, processing:result.status === 'processing'});
    }).catch(() => { /* Opening a new job never depends on history being available. */ });
    return () => controller.abort();
  }, [active, editing, user.canSmilePreview, user.telegramId, jobId, photo]);

  const syncBilling = useCallback((result: SmileJobStatus) => {
    if (result.billing) {
      setBilling(result.billing);
      setReceiptCost(result.generationCost);
      if (result.generationCost === 0 && result.billing !== 'reserved') {
        setUser({ smileGiftAvailable: result.billing === 'refunded' });
      }
    }
    if (result.balance !== undefined) setUser({ credits: result.balance });
  }, [setUser]);

  useEffect(() => {
    if (!billing) return;
    let active = true;
    void api.me().then((profile) => {
      if (active && profile?.user && profile.user.telegramId === user.telegramId) setUser({ credits: profile.user.credits, smileGiftAvailable: profile.user.smileGiftAvailable ?? false });
    }).catch(() => {});
    return () => { active = false; };
  }, [billing, setUser, user.telegramId]);

  useEffect(() => {
    if (!photo || !editing) return;
    if (photoKind === 'cropped' && !manualBoundary) {
      setCrop(null); setCropPreviewUrl(''); setCropState('idle');
      setCropNote('');
      return;
    }
    const controller = new AbortController(), revision = ++cropRevision.current;
    const timer = setTimeout(() => {
      controller.abort();
      advanceAfterCrop.current = false;
      setCropState('failed'); setCropNote('Поиск занял слишком много времени. Повторите попытку или укажите область улыбки вручную.');
    }, 45_000);
    setCrop(null); setCropPreviewUrl(''); setCropState('loading');
    setCropNote(photoKind === 'cropped' ? 'Готовим подтверждённый фрагмент улыбки на устройстве.' : 'Находим улыбку на устройстве. AI получит только фрагмент.');
    void import('../lib/smile-crop').then((module) => photoKind === 'cropped' && manualBoundary
      ? module.prepareManualSmileCrop(photo, manualBoundary, controller.signal)
      : module.prepareSmileCrop(photo, controller.signal)).then((prepared) => {
      if (controller.signal.aborted || cropRevision.current !== revision) return;
      setCrop(prepared); setCropPreviewUrl(URL.createObjectURL(prepared.photo));
      setCropState('ready'); setCropNote('');
      if (advanceAfterCrop.current) {
        advanceAfterCrop.current = false;
        setFormStep(1);
      }
    }).catch((err) => {
      if (cropRevision.current !== revision || controller.signal.aborted) return;
      advanceAfterCrop.current = false;
      setCrop(null); setCropState('failed'); setCropNote(cropErrorMessage(err));
    }).finally(() => clearTimeout(timer));
    return () => { cropRevision.current++; controller.abort(); clearTimeout(timer); };
  }, [photo, editing, cropAttempt, photoKind, manualBoundary]);

  useEffect(() => {
    if (!allowed || phase !== 'processing' || !jobId) return;
    const controller = new AbortController();
    const deadline = Date.now() + POLL_LIMIT_MS;
    let wake: ReturnType<typeof setTimeout> | undefined;
    let stopWait: (() => void) | undefined;
    const wait = (ms: number) => new Promise<void>((resolve) => { stopWait = resolve; wake = setTimeout(resolve, ms); });
    void (async () => {
      while (!controller.signal.aborted && Date.now() < deadline) {
        const checkedAt = Date.now();
        let delay = 4000;
        try {
          const result = await getSmileJobStatus(jobId, controller.signal);
          if (controller.signal.aborted) return;
          syncBilling(result);
          if (result.status === 'done') {
            setFinishing(true);
            setPortraitEnabled(Boolean(result.portraitEnabled));
            setPortraitStatus(result.portraitReceipt??'');
            const edited = await loadSmileResultBlob(result, controller.signal);
            const local = activeSource.current?.jobId === jobId ? activeSource.current : await loadSmileLocalSource(jobId);
            controller.signal.throwIfAborted();
            let image = edited;
            if (local) {
              const { compositeSmileCrop } = await import('../lib/smile-crop');
              image = await compositeSmileCrop(local.photo, edited, local.crop, controller.signal);
            }
            controller.signal.throwIfAborted();
            if (local) {
              activeSource.current = { jobId, photo: local.photo, crop: local.crop };
              setPhoto({ ...local.photo, url: URL.createObjectURL(local.photo.blob) });
            }
            setCropOnlyResult(!local && (isSmileCropJob(jobId) || result.generationCost !== undefined || smileResultId(getStartParam()) === jobId));
            setComparison(50);
            setResultImage({ blob: image, url: URL.createObjectURL(image) }); setError(''); setPhase('done'); return;
          }
          if (result.status === 'failed') {
            setError(smileErrorMessage(new SmilePreviewError(result.error ?? 'generation_failed')));
            setPhase('failed'); return;
          }
          if (result.status === 'prepared') {
            setError('Отправка не завершена: сервер ещё не запустил обработку. Можно подготовить новую примерку.');
            setPhase('prepared'); return;
          }
          if (result.stage === 'confirmation_pending') {
            setError('Сервис обработки не ответил вовремя. Примерка сохранена — проверьте её статус позже. Повторно отправлять фото не нужно.');
            setPhase('pending'); return;
          }
          // Account for time spent waiting on the network. Never overlap requests.
          delay = Math.max(750, 3500 - (Date.now() - checkedAt));
          setProcessingStage(result.stage === 'submitting' ? 'submitting' : 'processing');
          setError('');
        } catch (err) {
          if (controller.signal.aborted) return;
          const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : '';
          if (err instanceof SmilePreviewError && [404, 410].includes(err.status)) {
            setError(smileErrorMessage(err)); setPhase('failed'); return;
          }
          if (code === 'output_dimensions' || code === 'crop_unavailable') {
            setError(cropErrorMessage(err)); setPhase('pending'); return;
          }
          if (err instanceof SmilePreviewError && ([401, 403].includes(err.status) ||
            ['decryption_failed', 'missing_result', 'invalid_encrypted_image'].includes(err.code))) {
            setError(smileErrorMessage(err)); setPhase('pending'); return;
          }
          setError('Связь с сервером прервалась. Продолжаем проверять эту же примерку.');
        }
        await wait(delay);
      }
      if (!controller.signal.aborted) {
        setError('Примерка ещё не подтвердила готовность. Проверьте её статус — новый запуск не нужен.');
        setPhase('pending');
      }
    })();
    return () => { controller.abort(); clearTimeout(wake); stopWait?.(); };
  }, [allowed, phase, jobId, syncBilling]);

  async function pickPhoto(file: Blob | undefined, reflectHorizontally = false) {
    if (!file || busy) return;
    const revision = ++normalizingRevision.current;
    advanceAfterCrop.current = false;
    setCameraOpen(false); setNormalizing(true); setPhotoProgress(0); setError('');
    try {
      const normalized = await normalizeSmilePhoto(file, (value) => {
        if (revision === normalizingRevision.current) setPhotoProgress(value);
      }, reflectHorizontally);
      if (revision !== normalizingRevision.current) return;
      setPhoto({ ...normalized, url: URL.createObjectURL(normalized.blob) });
      setCrop(null); setConsent(false); setSendPhoto(false); setResultImage(null); setCropOnlyResult(false);
      setPhotoKind('portrait'); setManualBoundary(null); setBoundaryDraft(null); setBoundaryView(null);
      setCropPreviewUrl(''); setCropState('loading');
      setLocalSourceSaved(true); activeSource.current = null;
      rememberSmileJobId(user.telegramId, null); setJobId(null); setPhase('editing');
      setFormStep(0);
    } catch (err) {
      if (revision === normalizingRevision.current) setError(smileErrorMessage(err));
    } finally {
      if (revision === normalizingRevision.current) setNormalizing(false);
    }
  }

  function changePhotoKind(next: 'portrait' | 'cropped') {
    if (next === photoKind) return;
    advanceAfterCrop.current = false;
    setPhotoKind(next); setManualBoundary(null); setBoundaryDraft(null); setBoundaryView(null); setCrop(null); setCropPreviewUrl(''); setFormStep(0);
    setCropState('idle'); setCropNote(''); setConsent(false);
  }

  function changeBoundary(points: SmileCropPoint[]) {
    advanceAfterCrop.current = false; setBoundaryDraft(points);
    setManualBoundary(null); setCrop(null); setCropPreviewUrl(''); setCropState('idle'); setConsent(false);
  }

  function refineBoundary() {
    if (!photo) return;
    let left = photo.width * 0.18, right = photo.width * 0.82;
    let top = photo.height * 0.34, bottom = photo.height * 0.7;
    if (crop) {
      const xs = crop.polygon.map((p) => p.x - crop.offsetX + crop.region.x);
      const ys = crop.polygon.map((p) => p.y - crop.offsetY + crop.region.y);
      left = Math.min(...xs); right = Math.max(...xs); top = Math.min(...ys); bottom = Math.max(...ys);
    }
    changePhotoKind('cropped');
    setBoundaryDraft(Array.from({ length: 8 }, (_, i) => {
      const angle = Math.PI + i * Math.PI / 4;
      return { x: (left + right) / 2 + (right - left) / 2 * Math.cos(angle),
        y: (top + bottom) / 2 + (bottom - top) / 2 * Math.sin(angle) };
    }));
    setBoundaryView(crop?.region ?? null);
  }

  async function generate() {
    if (!canGenerate || !photo || !crop || submitting.current) return;
    submitting.current = true;
    const controller = new AbortController();
    submitController.current = controller;
    // Lower FDI IDs also make an older server fail explicitly instead of silently editing only the upper row.
    const teeth = mode === 'front' ? [13, 12, 11, 21, 22, 23, 43, 42, 41, 31, 32, 33]
      : [...UPPER_TEETH, 46, 45, 44, 43, 42, 41, 31, 32, 33, 34, 35, 36];
    const settings: SmileSettings = {
      rehabilitationMode: mode, shade, teeth,
      shades: Object.fromEntries(teeth.map((id) => [String(id), shade])),
      shape, translucency, zenithMode, imageResolution,
      ...(zenithMode === 'allow' ? { zenithInstruction: zenithInstruction.trim() } : {}),
    };
    const source = { photo: { blob: photo.blob, width: photo.width, height: photo.height }, crop };
    setError(''); setUploadProgress(5); setFinishing(false); setProcessingStage('submitting'); setPhase('uploading');
    let preparedId: string | null = null;
    try {
      const prepared = await prepareSmileJob(controller.signal, user.smileProvider ?? 'polza', smileCost);
      if (sendPhoto && (!prepared.background || !prepared.portraitEnabled)) {
        await deleteSmileJob(prepared.jobId, controller.signal).catch(() => {});
        throw new SmilePreviewError('smile_update_required');
      }
      if (prepared.generationCost !== smileCost) {
        await deleteSmileJob(prepared.jobId, controller.signal).catch(() => {});
        throw new SmilePreviewError('smile_price_changed');
      }
      if (!prepared.rehabilitationModes?.includes(mode) || (shape === 'natural' && !prepared.shapes?.includes('natural'))) {
        await deleteSmileJob(prepared.jobId, controller.signal).catch(() => {});
        throw new SmilePreviewError('smile_update_required');
      }
      preparedId = prepared.jobId;
      activeSource.current = { jobId: preparedId, ...source };
      markSmileCropJob(preparedId);
      rememberSmileJobId(user.telegramId, preparedId); setJobId(preparedId);
      setLocalSourceSaved(await saveSmileLocalSource(preparedId, source));
      controller.signal.throwIfAborted();
      setUploadProgress(15);
      const frame=sendPhoto ? await (await import('../lib/smile-crop')).telegramFrame(source.photo,source.crop,controller.signal) : null;
      const fractions = { photo: 0, mask: 0, frame:0 };
      const reportUpload = (kind: 'photo' | 'mask' | 'frame', fraction: number) => {
        if (controller.signal.aborted) return;
        fractions[kind] = fraction;
        const transferred = (crop.photo.size + 29) * fractions.photo + (crop.mask.size + 29) * fractions.mask;
        const extra = frame ? frame.size + 29 : 0;
        setUploadProgress(15 + Math.round(18 * (transferred+extra*fractions.frame) / (crop.photo.size + crop.mask.size + 58+extra)));
      };
      await Promise.all([
        ...(frame ? [uploadTelegramFrame(preparedId,frame,controller.signal,(fraction)=>reportUpload('frame',fraction))] : []),
        uploadSmilePng(prepared.photo.uploadUrl, crop.photo, prepared.encryption, preparedId, 'photo', controller.signal, (fraction) => reportUpload('photo', fraction)),
        uploadSmilePng(prepared.mask.uploadUrl, crop.mask, prepared.encryption, preparedId, 'mask', controller.signal, (fraction) => reportUpload('mask', fraction)),
      ]);
      const delivery = prepared.background ? (sendPhoto ? 'portrait-v2' : 'link-v1') : undefined;
      const result = await generateSmilePreview(preparedId, settings, controller.signal, smileCost, delivery);
      if (!controller.signal.aborted) {
        syncBilling(result);
        setError(''); setBackground(Boolean(delivery));
        setPhase('processing');
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        if (err instanceof SmilePreviewError && err.balance !== undefined) setUser({ credits: err.balance });
        setError(smileErrorMessage(err));
        if (preparedId && err instanceof SmilePreviewError && ['insufficient_generations', 'smile_price_changed', 'smile_gift_pending', 'smile_daily_limit', 'rate_limited'].includes(err.code)) {
          await deleteSmileJob(preparedId, controller.signal).catch(() => {});
          await deleteSmileLocalSource(preparedId).catch(() => {});
          if (controller.signal.aborted) return;
          rememberSmileJobId(user.telegramId, null); setJobId(null); activeSource.current = null;
          setConsent(false); setPhase('editing');
          controller.abort();
          return;
        }
        // Keep the same task after ambiguous submission; never create a second paid generation automatically.
        setPhase(preparedId ? 'pending' : 'editing');
        controller.abort();
      }
    } finally {
      submitting.current = false;
    }
  }

  async function sendFullResult() {
    const source=activeSource.current;
    if(!postConsent || !jobId || !source || source.jobId!==jobId || cropOnlyResult || sendingFull.current || deleting) return;
    sendingFull.current=true;
    setPortraitStatus('uploading');
    setError('');
    try {
      const {telegramFrame}=await import('../lib/smile-crop');
      const frame=await telegramFrame(source.photo,source.crop);
      const previous=await uploadTelegramFrame(jobId,frame);
      const receipt=previous || (await sendExistingPortrait(jobId)).receipt;
      setPortraitStatus(receipt);
    } catch {
      setPortraitStatus('');
      setError('Не удалось подтвердить отправку. Проверьте чат или повторите отправку здесь. Новая генерация не нужна.');
    } finally { sendingFull.current=false; }
  }

  useEffect(()=>{
    if(!jobId || phase!=='done' || !['pending','sending'].includes(portraitStatus))return;
    const controller=new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let attempts=0;
    const check=async()=>{
      try {
        const status=await getSmileJobStatus(jobId,controller.signal);
        if(controller.signal.aborted)return;
        if(status.portraitReceipt && !['pending','sending'].includes(status.portraitReceipt)){
          setPortraitStatus(status.portraitReceipt);return;
        }
      } catch { /* The server continues independently. */ }
      if(!controller.signal.aborted && ++attempts<10)timer=setTimeout(check,4500);
    };
    timer=setTimeout(check,2300);
    return ()=>{controller.abort();clearTimeout(timer);};
  },[phase,portraitStatus,jobId]);

  async function removePreview(keepPhoto = false) {
    if(sendingFull.current)return;
    if (busy || deleting || submitting.current) return;
    const controller = new AbortController();
    submitController.current = controller;
    setDeleting(true); setError('');
    try {
      if (jobId) {
        try { await deleteSmileJob(jobId, controller.signal); }
        catch (err) { if (!(err instanceof SmilePreviewError && err.status === 404)) throw err; }
        await deleteSmileLocalSource(jobId);
      }
      if (controller.signal.aborted) return;
      rememberSmileJobId(user.telegramId, null, jobId ?? undefined); setJobId(null); setPhase('editing');
      setSendPhoto(false); setBackground(false);
      setPostConsent(false);setPortraitEnabled(false);setPortraitStatus('');
      setBilling(undefined); setReceiptCost(undefined);
      setFormStep(0);
      activeSource.current = null; setResultImage(null); setConsent(false); setCropOnlyResult(false);
      advanceAfterCrop.current = false;
      setPhotoKind('portrait'); setManualBoundary(null); setBoundaryDraft(null); setBoundaryView(null); setCrop(null); setCropPreviewUrl(''); setCropState('idle');
      if (!keepPhoto) { setPhoto(null); setCrop(null); setCropPreviewUrl(''); setCropState('idle'); }
    } catch (err) {
      if (!controller.signal.aborted) setError(smileErrorMessage(err));
    } finally {
      if (!controller.signal.aborted) setDeleting(false);
    }
  }

  function newPreview() { void removePreview(true); }

  function moveComparison(event: PointerEvent<HTMLDivElement>) {
    const frame = event.currentTarget;
    if (!photo || cropOnlyResult || !event.isPrimary) return;
    if (event.type === 'pointerdown' && event.button === 0) frame.setPointerCapture(event.pointerId);
    if (!frame.hasPointerCapture(event.pointerId)) return;
    const bounds = frame.getBoundingClientRect();
    const percent = Math.round((event.clientX - bounds.left) * 100 / bounds.width);
    setComparison(Math.max(0, Math.min(100, percent)));
  }

  async function download() {
    if (!resultImage || !jobId || downloading) return;
    setDownloading(true); setError('');
    try { await downloadSmilePng(resultImage.blob, resultImage.url, jobId); }
    catch (err) { setError(smileErrorMessage(err)); }
    finally { setDownloading(false); }
  }

  return <Screen>
    <div className="smile-page">
      <div className="smile-topline"><button type="button" className="smile-back" onClick={goBack}><span aria-hidden="true">←</span>{editing && formStep > 0 ? 'Назад' : 'В студию'}</button><span className="smile-pilot">{(editing || receiptCost === undefined ? gift : receiptCost === 0) ? 'Бесплатная примерка' : user.smileGenerationCost ? `1 примерка = ${user.smileGenerationCost} ${pluralGenerations(user.smileGenerationCost)}` : 'ДЕМО · ПО ПРИГЛАШЕНИЮ'}</span></div>
      {allowed && editing && <div className="smile-wizard-step"><StepBadge n={formStep + 1} total={FORM_STEPS.length} /></div>}
      {phase !== 'done' && <header className="smile-hero">
        <span className="smile-eyebrow mono">LABFRAME · SMILE STUDIO</span>
        <h1 ref={stepHeading} tabIndex={-1}>{allowed && editing ? FORM_STEPS[formStep].title : <>Примерить <span>улыбку</span></>}</h1>
        <p>{allowed && editing ? FORM_STEPS[formStep].hint : 'Выберите вариант реабилитации, форму и оттенок. Можно загрузить портрет или обрезанную улыбку.'}</p>
      </header>}
      {phase !== 'done' && (!editing || formStep === FORM_STEPS.length - 1) && <p className="smile-disclaimer"><span aria-hidden="true">i</span>Визуальная примерка. Не клинический план и не гарантия результата лечения.</p>}

      {!balanceLoaded ? <div className="smile-status" role="status">Проверяем доступ…</div> : !allowed ?
        <div className="smile-status"><h2>Закрытый тест</h2><p>{!isSmilePreviewReady() ? 'Для примерки нужно подключение к серверу. Откройте рабочее мини-приложение в Telegram.' : 'Доступ к примерке выдаёт администратор. После приглашения откройте приложение заново.'}</p><button type="button" className="smile-secondary" onClick={() => reset('home')}>На главную</button></div> : <>
        {error && <div className="smile-error" role="alert">{error}</div>}
        {billing === 'refunded' && <p className="smile-billing-receipt" role="status">{receiptCost === 0 ? 'Бесплатная примерка снова доступна.' : '3 генерации вернулись на баланс.'}</p>}
        {!localSourceSaved && <p className="smile-error" role="status">Браузер не сохранил исходник для возврата к примерке. Не закрывайте эту страницу до скачивания полного фото.</p>}

        {busy && <div className="smile-status" role="status" aria-live="polite">
          <SmileProgress value={phase === 'uploading' ? uploadProgress : finishing ? 95 : processingStage === 'submitting' ? 33 : 67}
            label={phase === 'uploading' ? 'Загрузка' : finishing ? 'Сохранение' : processingStage === 'submitting' ? 'Запуск AI' : 'Обработка AI'} stages={PROGRESS_STAGES}
            activeStage={phase === 'uploading' ? 0 : finishing ? 2 : 1} />
          <h2>{phase === 'uploading' ? 'Загружаем фрагмент улыбки' : finishing ? 'Сохраняем готовую улыбку' : processingStage === 'submitting' ? 'Передаём запрос в AI' : 'Создаём вариант улыбки'}</h2>
          <p>{phase === 'uploading' ? (sendPhoto ? 'Загружаем зашифрованный кадр для бота. Пока не закрывайте приложение.' : 'Не закрывайте приложение до конца загрузки. Передаём только область рта.') : finishing ? 'Получаем результат и вклеиваем его в исходное фото на этом устройстве.' : background ? (sendPhoto ? 'Можно закрыть приложение. Когда всё будет готово, бот пришлёт полное фото и ссылку на результат.' : 'Можно закрыть приложение. Когда всё будет готово, бот пришлёт ссылку на результат.') : 'Проверяем готовность примерки. Повторно запускать её не нужно.'}</p>
          <p className="smile-hint">Прошло {Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, '0')} · {phase === 'processing' ? 'Повторно запускать не нужно' : 'Готовим файлы'}</p>
        </div>}

        {(phase === 'pending' || phase === 'prepared' || phase === 'failed') && <div className="smile-status"><h2>{phase === 'failed' ? 'Примерка не завершилась' : phase === 'prepared' ? 'Загрузка не завершена' : 'Проверим текущую примерку'}</h2><p>Задача сохранена. Если исходник доступен в браузере этого устройства, результат будет вклеен в полное фото.</p><div className="smile-actions">
          {phase === 'pending' && <button type="button" className="smile-primary" disabled={deleting} onClick={() => { setError(''); setPhase('processing'); }}>Проверить статус</button>}
          {phase !== 'pending' && <button type="button" className="smile-secondary" disabled={deleting} onClick={newPreview}>Подготовить новую примерку</button>}
          <button type="button" className="smile-text-button" disabled={deleting} onClick={() => void removePreview()}>{deleting ? 'Удаляем…' : 'Удалить примерку'}</button>
        </div></div>}

        {phase === 'done' && resultUrl && <section className="smile-section smile-result">
          <div className="smile-section-heading">
            <span className="smile-step" aria-hidden="true">✓</span>
            <h1 ref={stepHeading} tabIndex={-1}>{cropOnlyResult ? 'Фрагмент улыбки готов' : 'Примерка готова'}</h1>
          </div>
          {billing === 'charged' && <p className="smile-billing-receipt">{receiptCost === 0 ? 'Бесплатная примерка готова. Генерации не списаны.' : 'За примерку списано 3 генерации.'}</p>}
          <div className="smile-comparison" onPointerDown={moveComparison} onPointerMove={moveComparison}
            style={{ aspectRatio: photo && !cropOnlyResult ? String(photo.width) + ' / ' + photo.height : undefined }}>
            <img src={resultUrl} draggable={false} alt={cropOnlyResult ? 'Обработанный фрагмент улыбки' : 'Вариант улыбки после визуальной примерки'} className="smile-after-image" />
            {photo && !cropOnlyResult && <><img src={photo.url} alt="Исходное фото до примерки" className="smile-before-image" style={{ clipPath: 'inset(0 ' + (100 - comparison) + '% 0 0)' }} /><span className="smile-comparison-divider" style={{ left: comparison + '%' }} /><span className="smile-image-label smile-label-before">До</span><span className="smile-image-label smile-label-after">После</span></>}
          </div>
          {photo && !cropOnlyResult && <label className="smile-comparison-control">До <input type="range" min="0" max="100" value={comparison} onChange={(event) => setComparison(Number(event.target.value))} aria-label="Граница сравнения до и после" /> После</label>}
          {cropOnlyResult && <p className="smile-hint">Исходник больше недоступен на этом устройстве, поэтому показан только фрагмент. Откройте примерку на устройстве, с которого вы загрузили фото.</p>}
          {portraitEnabled && !cropOnlyResult && billing==='charged' && <div className="smile-portrait-delivery">
            {portraitStatus && portraitStatus!=='busy' ? <p className="smile-hint" role="status">
              {portraitStatus==='sent' ? 'Полное фото отправлено в личный чат с ботом.'
                : portraitStatus==='uploading' ? 'Передаём зашифрованный кадр. Пока не закрывайте приложение.'
                : ['pending','sending'].includes(portraitStatus) ? 'Отправляем полное фото в Telegram. Можно закрыть приложение.'
                : 'Отправка полного фото не подтверждена. Проверьте личный чат или скачайте PNG здесь.'}
            </p> : <>
              <PortraitPermission checked={postConsent} onChange={setPostConsent}/>
              <button type="button" className="smile-secondary" disabled={!postConsent || deleting} onClick={()=>void sendFullResult()}>Отправить полное фото в Telegram</button>
              <p className="smile-micro">{portraitStatus==='busy'?'Бот ещё отправляет предыдущее сообщение. Попробуйте через несколько секунд.':'Без новой генерации и списания с баланса.'}</p>
            </>}
          </div>}
          <p className="smile-hint">Это визуальная примерка. Проверьте форму, цвет и границы зубов перед показом пациенту. Результат лечения может отличаться.</p>
          <div className="smile-actions">
            <button type="button" className="smile-secondary" disabled={deleting || downloading} onClick={newPreview}>Настроить новую примерку</button>
            <button type="button" className="smile-text-button" disabled={deleting || downloading} onClick={() => void removePreview()}>{deleting ? 'Удаляем…' : 'Удалить примерку'}</button>
          </div>
          <p className="smile-micro">Удаление очищает файлы LabFrame и локальный исходник этой примерки. Копии у внешнего AI и в чате Telegram удаляются отдельно.</p>
        </section>}

        {editing && <>
          {formStep === 0 && <>
          {needsBalance && <div className="smile-balance-warning">
            <p>Для примерки нужно {priceLabel}. На балансе {user.credits} {pluralGenerations(user.credits)}.</p>
            <button type="button" className="smile-secondary" onClick={() => push('pricing')}>Пополнить баланс</button>
          </div>}
          {recent && !photo && !cameraOpen && !normalizing && <button type="button" className="smile-secondary" onClick={() => {
            rememberSmileJobId(user.telegramId, recent.id);
            setError(''); setJobId(recent.id); setPhase('processing'); setRecent(null);
          }}>{recent.processing ? 'Вернуться к текущей примерке' : 'Открыть последнюю примерку'}</button>}
          <FormSection step="01" title="Начнём с фотографии">
            {cameraOpen ? <SmileSelfieCamera onCapture={(file) => void pickPhoto(file)} onClose={() => setCameraOpen(false)} /> : <>
            <input ref={fileInput} className="smile-file-input" type="file" accept="image/*" onChange={(event) => { void pickPhoto(event.target.files?.[0]); event.target.value = ''; }} disabled={normalizing} aria-label="Выбрать фотографию пациента" />
            {normalizing && <div className="smile-photo-progress" role="status"><SmileProgress value={photoProgress} label="Подготовка фото" /></div>}
            <button type="button" className={'smile-upload' + (photo ? ' has-photo' : '')} onClick={() => fileInput.current?.click()} disabled={normalizing}>
              {photo ? <><img src={photo.url} alt="Исходное фото" /><span className="smile-upload-overlay">Заменить фото ↗</span></> : <><span className="smile-upload-icon" aria-hidden="true"><svg width="26" height="26" viewBox="0 0 24 24" fill="none"><rect x="3" y="3" width="18" height="18" rx="5" stroke="currentColor" strokeWidth="1.5" /><circle cx="8.5" cy="8.5" r="1.5" fill="currentColor" /><path d="m4 17 5-5 4 4 3-3 5 5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg></span><strong>{normalizing ? 'Подготавливаем фото…' : 'Выбрать фотографию'}</strong><span>Открытая улыбка, хороший свет, зубы в фокусе</span><span className="smile-upload-formats mono">JPEG / PNG · до 20 МБ</span></>}
            </button>
            {photo && <p className="smile-photo-meta mono">PNG · {photo.width} × {photo.height} · {(photo.blob.size / 1024 / 1024).toFixed(1)} МБ</p>}
            <button type="button" className="smile-secondary" disabled={normalizing} onClick={() => { advanceAfterCrop.current = false; setCameraOpen(true); }}>Сделать селфи</button>
            {photo && <button type="button" className="smile-text-button" disabled={normalizing} onClick={() => void pickPhoto(photo.blob, true)}>Отразить по горизонтали</button>}
            <p className="smile-micro">AI получит только область улыбки. Отправка полного фото в бот — по вашему выбору.</p>
            </>}
          </FormSection>

          {photo && !cameraOpen && !normalizing && <FormSection step="01" title="Область улыбки">
            {photoKind === 'cropped' && boundaryDraft && <SmileCropBoundary url={photo.url} width={photo.width} height={photo.height}
              points={boundaryDraft} valid={validDraft} viewRegion={boundaryView} onChange={changeBoundary} />}
            {cropState === 'loading' && <p role="status" aria-live="polite" className="smile-hint">{cropNote}</p>}
            {cropState === 'failed' && <p role="alert" className="smile-hint">{cropNote}</p>}
            {photoKind === 'portrait' && cropState === 'failed' && <button type="button" className="smile-secondary" onClick={() => { setConsent(false); setCropAttempt((n) => n + 1); }}>Повторить поиск улыбки</button>}
            {photoKind === 'portrait' && cropState !== 'ready' && <button type="button" className="smile-text-button" onClick={refineBoundary}>Указать область вручную</button>}
            {photoKind === 'cropped' && <button type="button" className="smile-text-button" onClick={() => changePhotoKind('portrait')}>Вернуться к автопоиску</button>}
            {cropState === 'ready' && crop && <>
              <CropPreview crop={crop} url={cropPreviewUrl} />
              <p className="smile-mask-note is-ready">{photoKind === 'portrait' ? '✓ Фрагмент улыбки подготовлен автоматически' : '✓ Подтверждённый фрагмент улыбки готов'}</p>
              <p className="smile-micro">Если область подходит, нажмите «Далее».</p>
              {photoKind === 'portrait' && <button type="button" className="smile-text-button" onClick={refineBoundary}>Уточнить область</button>}
              <QualityHints hints={crop.qualityHints} />
            </>}
            {photoKind === 'cropped' && cropState === 'idle' && validDraft && <p className="smile-micro">Нажмите «Далее», чтобы использовать этот контур.</p>}
          </FormSection>}
          </>}

          {photo && formStep === 1 && <>
            <FormSection step="02" title="Вариант улыбки">
              <div className="smile-modes" role="group" aria-label="Вариант реабилитации">{MODES.map((option) => <button type="button" key={option.id} className={mode === option.id ? 'is-selected' : ''} aria-pressed={mode === option.id} onClick={() => { setConsent(false); setMode(option.id); }}><strong>{option.label}</strong><span>{option.description}</span></button>)}</div>
              {mode === 'front' && <p className="smile-micro">Меняем передние зубы и клыки. Жевательные зубы просим AI сохранить.</p>}
            </FormSection>
          </>}
          {photo && formStep === 1 && <>
            <FormSection step="02" title="Оттенок зубов">
              <div className="smile-palette" role="group" aria-label="Общий оттенок зубов">{SMILE_SHADES.map((option, index) => <button type="button" key={option} className={shade === option ? 'is-selected' : ''} aria-pressed={shade === option} onClick={() => { setConsent(false); setShade(option); }}><span className="smile-swatch" style={{ background: SHADE_COLORS[index] }} aria-hidden="true" /><span>{option}</span></button>)}</div>
              <p className="smile-micro">Один оттенок для всех изменяемых зубов. Образцы на экране условны.</p>
            </FormSection>
          </>}
          {photo && formStep === 1 && <>
            <FormSection step="02" title="Форма и прозрачность">
              <div className="smile-shapes" role="group" aria-label="Форма зубов">{SHAPES.map((option) => <button type="button" key={option.id} className={shape === option.id ? 'is-selected' : ''} aria-pressed={shape === option.id} onClick={() => { setConsent(false); setShape(option.id); }}><ShapeGlyph shape={option.id} /><span>{option.label}</span></button>)}</div>
              {shape === 'natural' && <p className="smile-micro">AI гармонизирует форму видимых коронок, сохраняя естественную текстуру. Детали внутри области рта проверьте на результате.</p>}
              <h3>Прозрачность режущего края</h3><div className="smile-segmented" role="group" aria-label="Прозрачность режущего края"><button type="button" className={translucency === 'none' ? 'is-selected' : ''} aria-pressed={translucency === 'none'} onClick={() => { setConsent(false); setTranslucency('none'); }}>Без прозрачности</button><button type="button" className={translucency === 'natural' ? 'is-selected' : ''} aria-pressed={translucency === 'natural'} onClick={() => { setConsent(false); setTranslucency('natural'); }}>Естественная</button></div>
              <details className="smile-details"><summary>Дополнительные настройки</summary>
                <h3>Детализация</h3><div className="smile-segmented" role="group" aria-label="Детализация генерации"><button type="button" className={imageResolution === '1K' ? 'is-selected' : ''} aria-pressed={imageResolution === '1K'} onClick={() => { setConsent(false); setImageResolution('1K'); }}>1K</button><button type="button" className={imageResolution === '2K' ? 'is-selected' : ''} aria-pressed={imageResolution === '2K'} onClick={() => { setConsent(false); setImageResolution('2K'); }}>2K</button></div>
                <h3>Десневые зениты</h3><div className="smile-segmented" role="group" aria-label="Коррекция десневых зенитов"><button type="button" className={zenithMode === 'preserve' ? 'is-selected' : ''} aria-pressed={zenithMode === 'preserve'} onClick={() => { setConsent(false); setZenithMode('preserve'); }}>Сохранить</button><button type="button" className={zenithMode === 'allow' ? 'is-selected' : ''} aria-pressed={zenithMode === 'allow'} onClick={() => { setConsent(false); setZenithMode('allow'); }}>Разрешить коррекцию</button></div>
                {zenithMode === 'allow' && <label className="smile-instruction">Точное указание для области улыбки<textarea maxLength={160} rows={3} value={zenithInstruction} onChange={(event) => { setConsent(false); setZenithInstruction(event.target.value); }} placeholder="Опишите только изменение контура. Без имён и диагнозов" required /><span className="smile-micro">{contactInInstruction ? 'Уберите телефон, адрес или ссылку из описания.' : `${zenithInstruction.length} / 160`}</span></label>}
              </details>
            </FormSection>
          </>}
          {photo && formStep === 2 && <>
            <FormSection step="03" title="Создание примерки">
              {crop && cropPreviewUrl && <CropPreview crop={crop} url={cropPreviewUrl} />}
              <QualityHints hints={crop?.qualityHints} />
              <div className="smile-summary"><span>Режим</span><strong>{MODES.find((option) => option.id === mode)?.label}</strong><span>Челюсти</span><strong>Верхняя и нижняя · только видимые зубы</strong><span>Цвет</span><strong>{shade}</strong><span>Форма</span><strong>{SHAPES.find((option) => option.id === shape)?.label}</strong></div>
              <details className="smile-details smile-privacy"><summary>Что увидит AI и что получит бот</summary><p>Для сравнения храните исходник в браузере этого устройства. Если выбрать полное фото в Telegram, сервер LabFrame временно получит зашифрованный кадр с закрытой областью рта для сборки результата. Он доступен для вклейки 24 часа; после этого очищается при следующем обращении к примерке. Удаление примерки очищает его сразу.</p><p>Фрагмент и результат хранятся в LabFrame зашифрованными. Внешний AI видит фрагмент; он может оставаться узнаваемым. {user.smileProvider === 'fal' ? 'Обработка — fal.ai.' : 'Обработка — Polza.ai.'} У внешнего сервиса свои условия хранения и удаления.</p></details>
              <button type="button" className="labframe-terms-link" onClick={() => push('terms')}>Правила примерки и списания</button>
              <label className="smile-consent"><input type="checkbox" checked={consent} onChange={(event) => setConsent(event.target.checked)} /><span>У меня есть право использовать фото и передать этот фрагмент внешнему AI за рубежом. Для чужого фото я получил письменное согласие человека. В кадре и описании нет имён, контактов и медицинских записей.</span></label>
              {user.smileGenerationCost !== undefined && <>
                <PortraitPermission checked={sendPhoto} onChange={setSendPhoto}/>
                {!sendPhoto && <p className="smile-micro">Без этой отметки бот пришлёт только ссылку. Полный портрет останется на этом устройстве.</p>}
              </>}
              {priceLabel ? <div className="smile-checkout">
                <div><span>1 примерка улыбки</span><strong>= {priceLabel}</strong></div>
                <div><span>На балансе</span><strong>{user.credits} {pluralGenerations(user.credits)}</strong></div>
                <p>{gift ? 'За эту примерку ничего не спишем. При ошибке подарок сохранится. Каждая следующая примерка стоит 3 генерации LabFrame.' : needsBalance ? 'Пополните баланс, чтобы запустить примерку.' : `Загрузка и скачивание бесплатны. При запуске зарезервируем ${priceLabel} с общего баланса LabFrame. Спишем за готовую примерку. При ошибке вернём резерв.`}</p>
              </div> : <p className="smile-cost-note">В закрытом тесте примерки не списываются с вашего баланса генераций.</p>}
              {cropState !== 'ready' && <p className="smile-micro" role="status">Вернитесь на шаг «Фото улыбки» и подготовьте область рта.</p>}
              {cropState === 'ready' && !consent && <p className="smile-micro">Для запуска отметьте согласие на обработку фото.</p>}
            </FormSection>
          </>}
        </>}
      </>}
    </div>
  </Screen>;
}
