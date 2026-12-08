import {
  useEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type UIEvent as ReactUIEvent,
} from 'react';
import { triggerHaptic } from '@/core/native-bridge';
import { ChevronLeftIcon, XIcon } from './icons';
import { pushOverlayBack } from './overlay-back';

/**
 * Sovra Mobil 2.0 bileşen seti. Stiller `styles/kit.css` içindedir (`sv-` önekli).
 * Kurallar: dokunma hedefi ≥ 44 px, ekran başına tek birincil eylem, ikincil eylemler alt sayfada.
 */

export function TopBar(props: {
  title?: ReactNode;
  subtitle?: ReactNode;
  /** Sekme kök ekranları: büyük, sola yaslı başlık. */
  large?: boolean;
  onBack?: () => void;
  leading?: ReactNode;
  trailing?: ReactNode;
  onTitleClick?: () => void;
  titleLabel?: string;
  /** İçerik altına kaydırılınca alt çizgi gösterir (`useScrolled`). */
  scrolled?: boolean;
}) {
  const titleContent = (
    <>
      {props.title ? <span className="sv-topbar-title">{props.title}</span> : null}
      {props.subtitle ? <span className="sv-topbar-sub">{props.subtitle}</span> : null}
    </>
  );
  return (
    <header
      className={`sv-topbar${props.large ? ' is-large' : ''}${props.scrolled ? ' is-scrolled' : ''}`}
    >
      {props.onBack ? (
        <IconButton label="Geri" onClick={props.onBack} className="sv-topbar-back">
          <ChevronLeftIcon size={24} />
        </IconButton>
      ) : null}
      {props.leading}
      {props.onTitleClick ? (
        <button
          type="button"
          className="sv-topbar-titles is-button"
          onClick={props.onTitleClick}
          aria-label={props.titleLabel}
        >
          {titleContent}
        </button>
      ) : (
        <div className="sv-topbar-titles">{titleContent}</div>
      )}
      {props.trailing ? <div className="sv-topbar-trailing">{props.trailing}</div> : null}
    </header>
  );
}

export function IconButton(
  props: {
    label: string;
    badge?: number | boolean;
    tone?: 'default' | 'accent' | 'warn';
    active?: boolean;
    children: ReactNode;
  } & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label' | 'children'>
) {
  const { label, badge, tone, active, children, className, onClick, ...rest } = props;
  return (
    <button
      type="button"
      {...rest}
      aria-label={label}
      title={label}
      className={`sv-icon-btn${tone && tone !== 'default' ? ` is-${tone}` : ''}${
        active ? ' is-active' : ''
      }${className ? ` ${className}` : ''}`}
      onClick={(event) => {
        triggerHaptic('light');
        onClick?.(event);
      }}
    >
      {children}
      {badge ? (
        <span className="sv-badge" aria-hidden="true">
          {typeof badge === 'number' ? (badge > 9 ? '9+' : badge) : ''}
        </span>
      ) : null}
    </button>
  );
}

export type TabId = 'home' | 'pano' | 'projects' | 'accounts' | 'settings';

export function TabBar(props: {
  active: TabId | null;
  items: { id: TabId; label: string; icon: ReactNode; dot?: 'warn' | 'danger' | null }[];
  onSelect: (id: TabId) => void;
}) {
  return (
    <nav
      className={`sv-tabbar${props.items.length >= 5 ? ' is-five' : ''}`}
      aria-label="Ana gezinme"
    >
      {props.items.map((item) => {
        const active = props.active === item.id;
        return (
          <button
            key={item.id}
            type="button"
            className={`sv-tab${active ? ' is-active' : ''}`}
            aria-current={active ? 'page' : undefined}
            onClick={() => {
              triggerHaptic('light');
              props.onSelect(item.id);
            }}
          >
            <span className="sv-tab-icon">
              {item.icon}
              {item.dot ? (
                <span className={`sv-tab-dot is-${item.dot}`} aria-hidden="true" />
              ) : null}
            </span>
            <span className="sv-tab-label">{item.label}</span>
          </button>
        );
      })}
    </nav>
  );
}

/**
 * Alttan açılan sayfa. Android geri tuşu en üstteki sayfayı kapatır (`overlay-back`).
 * `open` false iken hiç çizilmez.
 */
export function Sheet(props: {
  open: boolean;
  onClose: () => void;
  title?: ReactNode;
  subtitle?: ReactNode;
  headerAction?: ReactNode;
  footer?: ReactNode;
  /** `full`: klavye/uzun içerik için ekranın neredeyse tamamı. */
  size?: 'auto' | 'full';
  className?: string;
  children: ReactNode;
}) {
  const onCloseRef = useRef(props.onClose);
  onCloseRef.current = props.onClose;
  useEffect(() => {
    if (!props.open) return;
    return pushOverlayBack(() => onCloseRef.current());
  }, [props.open]);
  if (!props.open) return null;
  return (
    <div className="sv-sheet-root" role="presentation">
      <button
        type="button"
        className="sv-sheet-backdrop"
        aria-label="Kapat"
        tabIndex={-1}
        onClick={props.onClose}
      />
      <section
        className={`sv-sheet${props.size === 'full' ? ' is-full' : ''}${
          props.className ? ` ${props.className}` : ''
        }`}
        role="dialog"
        aria-modal="true"
      >
        <div className="sv-sheet-handle" aria-hidden="true" />
        {props.title || props.headerAction ? (
          <header className="sv-sheet-head">
            <div className="sv-sheet-titles">
              {props.title ? <h2 className="sv-sheet-title">{props.title}</h2> : null}
              {props.subtitle ? <p className="sv-sheet-sub">{props.subtitle}</p> : null}
            </div>
            {props.headerAction}
            <IconButton label="Kapat" onClick={props.onClose} className="sv-sheet-close">
              <XIcon size={20} />
            </IconButton>
          </header>
        ) : null}
        <div className="sv-sheet-body">{props.children}</div>
        {props.footer ? <footer className="sv-sheet-foot">{props.footer}</footer> : null}
      </section>
    </div>
  );
}

export function Section(props: {
  title?: ReactNode;
  count?: number;
  action?: ReactNode;
  tone?: 'default' | 'warn' | 'accent';
  children: ReactNode;
  className?: string;
}) {
  return (
    <section
      className={`sv-section${props.tone && props.tone !== 'default' ? ` is-${props.tone}` : ''}${
        props.className ? ` ${props.className}` : ''
      }`}
    >
      {props.title || props.action ? (
        <div className="sv-section-head">
          <h3 className="sv-section-title">
            {props.title}
            {props.count !== undefined ? (
              <span className="sv-section-count">{props.count}</span>
            ) : null}
          </h3>
          {props.action}
        </div>
      ) : null}
      {props.children}
    </section>
  );
}

/** Uzun basmayı (450 ms) dokunmadan ayırır; uzun basma sonrası gelen tıklamayı yutar. */
export function useLongPress(onLongPress: (() => void) | undefined) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fired = useRef(false);
  const origin = useRef<{ x: number; y: number } | null>(null);
  const cancel = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  useEffect(() => cancel, []);
  if (!onLongPress) return { handlers: {}, consumeClick: () => false };
  return {
    handlers: {
      onPointerDown: (event: ReactPointerEvent) => {
        fired.current = false;
        origin.current = { x: event.clientX, y: event.clientY };
        cancel();
        timer.current = setTimeout(() => {
          fired.current = true;
          triggerHaptic('medium');
          onLongPress();
        }, 450);
      },
      onPointerMove: (event: ReactPointerEvent) => {
        const start = origin.current;
        if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 10) cancel();
      },
      onPointerUp: cancel,
      onPointerLeave: cancel,
      onPointerCancel: cancel,
      onContextMenu: (event: ReactMouseEvent) => {
        event.preventDefault();
        if (!fired.current) {
          fired.current = true;
          cancel();
          onLongPress();
        }
      },
    },
    consumeClick: () => {
      if (!fired.current) return false;
      fired.current = false;
      return true;
    },
  };
}

export function Row(props: {
  leading?: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  trailing?: ReactNode;
  onClick?: () => void;
  onLongPress?: () => void;
  tone?: 'default' | 'warn' | 'danger' | 'accent';
  chevron?: boolean;
  className?: string;
  ariaLabel?: string;
}) {
  const press = useLongPress(props.onLongPress);
  const body = (
    <>
      {props.leading ? <span className="sv-row-leading">{props.leading}</span> : null}
      <span className="sv-row-main">
        <span className="sv-row-title">{props.title}</span>
        {props.subtitle ? <span className="sv-row-sub">{props.subtitle}</span> : null}
      </span>
      {props.trailing ? <span className="sv-row-trailing">{props.trailing}</span> : null}
      {props.chevron ? (
        <span className="sv-row-chevron" aria-hidden="true">
          ›
        </span>
      ) : null}
    </>
  );
  const cls = `sv-row${props.tone && props.tone !== 'default' ? ` is-${props.tone}` : ''}${
    props.className ? ` ${props.className}` : ''
  }`;
  if (!props.onClick) return <div className={cls}>{body}</div>;
  return (
    <button
      type="button"
      className={`${cls} is-pressable`}
      aria-label={props.ariaLabel}
      {...press.handlers}
      onClick={() => {
        if (press.consumeClick()) return;
        triggerHaptic('light');
        props.onClick?.();
      }}
    >
      {body}
    </button>
  );
}

export function Chip(props: {
  selected?: boolean;
  onClick?: () => void;
  leading?: ReactNode;
  trailing?: ReactNode;
  tone?: 'default' | 'warn' | 'accent';
  children: ReactNode;
  ariaLabel?: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      className={`sv-chip${props.selected ? ' is-selected' : ''}${
        props.tone && props.tone !== 'default' ? ` is-${props.tone}` : ''
      }`}
      aria-pressed={props.selected}
      aria-label={props.ariaLabel}
      disabled={props.disabled}
      onClick={() => {
        triggerHaptic('light');
        props.onClick?.();
      }}
    >
      {props.leading}
      <span className="sv-chip-label">{props.children}</span>
      {props.trailing}
    </button>
  );
}

export function Button(
  props: {
    variant?: 'primary' | 'secondary' | 'ghost' | 'danger';
    size?: 'md' | 'lg' | 'sm';
    block?: boolean;
    leading?: ReactNode;
    busy?: boolean;
    children: ReactNode;
  } & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'>
) {
  const { variant, size, block, leading, busy, children, className, ...rest } = props;
  return (
    <button
      type="button"
      {...rest}
      disabled={rest.disabled || busy}
      className={`sv-btn is-${variant ?? 'secondary'} is-${size ?? 'md'}${block ? ' is-block' : ''}${
        className ? ` ${className}` : ''
      }`}
    >
      {busy ? <span className="spinner xs" aria-hidden="true" /> : leading}
      <span>{children}</span>
    </button>
  );
}

/** Seçim listesi satırı (alt sayfalardaki tekli seçimler için). */
export function Option(props: {
  selected: boolean;
  onSelect: () => void;
  leading?: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  trailing?: ReactNode;
}) {
  return (
    <button
      type="button"
      role="option"
      aria-selected={props.selected}
      className={`sv-option${props.selected ? ' is-selected' : ''}`}
      onClick={() => {
        triggerHaptic('light');
        props.onSelect();
      }}
    >
      {props.leading ? <span className="sv-option-leading">{props.leading}</span> : null}
      <span className="sv-option-main">
        <span className="sv-option-title">{props.title}</span>
        {props.subtitle ? <span className="sv-option-sub">{props.subtitle}</span> : null}
      </span>
      {props.trailing}
      <span className="sv-option-check" aria-hidden="true" />
    </button>
  );
}

/** Basit kaydırma durumu: üst çubuk içerik altına girince çizgi gösterir. */
export function useScrolled(threshold = 4) {
  const [scrolled, setScrolled] = useState(false);
  const onScroll = (event: ReactUIEvent<HTMLElement>) => {
    const next = event.currentTarget.scrollTop > threshold;
    setScrolled((prev) => (prev === next ? prev : next));
  };
  return { scrolled, onScroll };
}

export function EmptyState(props: {
  icon?: ReactNode;
  title: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="sv-empty">
      {props.icon ? <div className="sv-empty-icon">{props.icon}</div> : null}
      <p className="sv-empty-title">{props.title}</p>
      {props.children ? <p className="sv-empty-desc">{props.children}</p> : null}
      {props.action}
    </div>
  );
}

export function StatusDot(props: { status: 'working' | 'warn' | 'danger' | 'unread' | 'ok' }) {
  return <span className={`sv-status-dot is-${props.status}`} aria-hidden="true" />;
}
