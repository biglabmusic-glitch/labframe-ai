export type WorkType = 'crown' | 'veneer' | 'bridge' | 'other';
export type StyleId = 'clean' | 'dark' | 'soft';
export type FormatId = '4x5' | '1x1' | '9x16';
export type TextType = 'short' | 'sell' | 'tech' | 'none';
export type BrandingKind = 'logo' | 'name' | 'none';
export type SmileInviteStatus = 'accepted' | 'already' | 'invalid' | 'expired' | 'used' | 'revoked' | 'unavailable';
export type JobStatus =
  | 'created'
  | 'photo_uploaded'
  | 'settings_selected'
  | 'processing'
  | 'done'
  | 'failed';

export interface User {
  telegramId?: number;
  username?: string;
  name: string;
  initials: string;
  avatarUrl?: string;
  /** Остаток генераций. Не сгорает, пополняется покупкой пакета. */
  credits: number;
  isAdmin?: boolean;
  /** Сервер возвращает цену, когда этому аккаунту доступна платная примерка. */
  canSmilePreview?: boolean;
  smileGenerationCost?: number;
  smileGiftAvailable?: boolean;
  smileProvider?: 'polza'|'fal';
  smileInviteStatus?: SmileInviteStatus;
  refCode?: string;
  referralsCount?: number;
  referralsPaid?: number;
}

export interface BrandData {
  logoUrl?: string;          // публичный/подписанный URL для рендера в UI
  logoPath?: string;         // путь в storage bucket 'brand' (для отправки в /save-brand)
  logoFileName?: string;
  masterName?: string;
  labName?: string;
  defaultStyle?: StyleId;
  logoPlacement: 'bottom-right' | 'bottom-left' | 'top-right' | 'top-left';
  hashtags: string[];
  /** ID из app/src/lib/fonts.ts — шрифт подписи. Передаётся агенту. */
  fontId?: string;
}

export interface Draft {
  photo?: {
    name: string;
    size: string;
    resolution: string;
    url?: string;          // локальный blob-URL для превью
    photoPath?: string;    // путь в Storage bucket 'photos', нужен create-job
  };
  workType?: WorkType;
  style?: StyleId;
  branding?: BrandingKind;
  format?: FormatId;
  textType?: TextType;
  /** Декор: id пресета (или 'custom'); addition — только для custom. undefined = без декора. */
  decor?: { preset: string; addition?: string };
  status: JobStatus;
}

export interface Job {
  id: string;
  style: StyleId;
  format: FormatId;
  workType?: WorkType;
  createdAt: number;
  thumbBg: string;
  dark?: boolean;
  resultUrl?: string;     // временный подписанный URL готовой картинки
  thumbUrl?: string;      // уменьшенная копия для квадратика на Home (нет — берём resultUrl)
  captionMain?: string;   // первая строка подписи (preview под миниатюрой)
}
