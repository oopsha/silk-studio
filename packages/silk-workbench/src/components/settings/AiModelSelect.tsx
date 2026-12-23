import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import type { AiProviderId } from "../../platform/configuration/configurationDefaults";
import { useI18n } from "../../platform/i18n/useI18n";
import {
  AI_MODELS,
  findAiModel,
  type AiModelInfo,
} from "../../services/settings/aiSettingsConstants";
import "./AiModelSelect.css";

type AiModelSelectProps = {
  provider: AiProviderId;
  value: string;
  onChange: (model: string) => void;
  /** Small borderless trigger for the chat composer; its menu lines up with the trigger's left edge. */
  compact?: boolean;
  disabled?: boolean;
};

const MENU_WIDTH = 250;
const GAP = 4;

function AiModelSelect({
  provider,
  value,
  onChange,
  compact = false,
  disabled = false,
}: AiModelSelectProps) {
  const { t } = useI18n();
  const [menuStyle, setMenuStyle] = useState<CSSProperties | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [moreOnRight, setMoreOnRight] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const moreTriggerRef = useRef<HTMLButtonElement>(null);
  const moreMenuRef = useRef<HTMLDivElement>(null);
  const isOpen = menuStyle !== null;

  const models = AI_MODELS[provider];
  const featured = models.filter((model) => model.featured);
  const others = models.filter((model) => !model.featured);
  const selected = findAiModel(provider, value);

  const close = useCallback((restoreFocus = false) => {
    setMenuStyle(null);
    setMoreOpen(false);
    if (restoreFocus) triggerRef.current?.focus();
  }, []);

  function open(): void {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const left = Math.max(
      GAP,
      compact
        ? Math.min(rect.left, window.innerWidth - MENU_WIDTH - GAP)
        : rect.right - MENU_WIDTH,
    );
    // The menu sits near the right edge of the window, so the submenu normally opens leftwards.
    setMoreOnRight(left < MENU_WIDTH + GAP);
    const openUp =
      rect.bottom + 200 > window.innerHeight && rect.top > window.innerHeight / 2;
    setMenuStyle({
      left,
      width: MENU_WIDTH,
      ...(openUp
        ? { bottom: window.innerHeight - rect.top + GAP }
        : { top: rect.bottom + GAP }),
    });
  }

  useLayoutEffect(() => {
    if (!isOpen) return;
    const checked = menuRef.current?.querySelector<HTMLElement>(
      '[aria-checked="true"]',
    );
    (checked ?? menuRef.current?.querySelector<HTMLElement>("button"))?.focus();
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (
        !menuRef.current?.contains(target) &&
        !triggerRef.current?.contains(target)
      ) {
        close();
      }
    };
    const onViewportChange = () => close();
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("blur", onViewportChange);
    document.addEventListener("scroll", onViewportChange, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("blur", onViewportChange);
      document.removeEventListener("scroll", onViewportChange, true);
    };
  }, [close, isOpen]);

  useEffect(() => close(), [close, provider, disabled]);

  function openMoreWithKeyboard(): void {
    setMoreOpen(true);
    requestAnimationFrame(() =>
      moreMenuRef.current?.querySelector<HTMLElement>("button")?.focus(),
    );
  }

  function handleMenuKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    const active = document.activeElement as HTMLElement | null;
    const inMore = moreMenuRef.current?.contains(active) ?? false;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    } else if (event.key === "Tab") {
      event.preventDefault();
      close(true);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const scope = inMore ? moreMenuRef.current : menuRef.current;
      const items = Array.from(
        scope?.querySelectorAll<HTMLElement>("button") ?? [],
      ).filter((item) => inMore || !moreMenuRef.current?.contains(item));
      const step = event.key === "ArrowDown" ? 1 : -1;
      const index = items.findIndex((item) => item === active);
      items[(index + step + items.length) % items.length]?.focus();
    } else if (inMore && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
      event.preventDefault();
      setMoreOpen(false);
      moreTriggerRef.current?.focus();
    } else if (
      active === moreTriggerRef.current &&
      ["ArrowLeft", "ArrowRight", "Enter", " "].includes(event.key)
    ) {
      event.preventDefault();
      openMoreWithKeyboard();
    }
  }

  function tierBadge(freeTier: boolean) {
    return (
      <span
        className={`ai-model-select__badge${freeTier ? " ai-model-select__badge--free" : ""}`}
      >
        {freeTier ? t("settings.ai.modelFreeTier") : t("settings.ai.modelPaid")}
      </span>
    );
  }

  function renderModel(model: AiModelInfo, inMore: boolean) {
    const checked = model.id === selected?.id;
    const price = t("settings.ai.modelPrice")
      .replace("{input}", String(model.inputPerMillionUsd))
      .replace("{output}", String(model.outputPerMillionUsd));
    return (
      <button
        key={model.id}
        type="button"
        role="menuitemradio"
        aria-checked={checked}
        className="ai-model-select__item"
        title={`${model.id}\n${price}`}
        onMouseEnter={inMore ? undefined : () => setMoreOpen(false)}
        onClick={() => {
          onChange(model.id);
          close(true);
        }}
      >
        <span className="ai-model-select__check" aria-hidden="true">
          {checked ? "✓" : ""}
        </span>
        <span className="ai-model-select__label">{model.label}</span>
        {tierBadge(model.freeTier)}
      </button>
    );
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={
          compact ? "ai-model-select ai-model-select--compact" : "settings-control ai-model-select"
        }
        title={compact ? t("settings.ai.model") : undefined}
        disabled={disabled}
        aria-label={t("settings.ai.model")}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        onClick={() => (isOpen ? close() : open())}
        onKeyDown={(event) => {
          if (!isOpen && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
            event.preventDefault();
            open();
          }
        }}
      >
        <span className="ai-model-select__label">{selected?.label ?? value}</span>
        {tierBadge(selected?.freeTier ?? false)}
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4 6L8 10L12 6" stroke="currentColor" strokeWidth="1.25" /></svg>
      </button>
      {menuStyle
        ? createPortal(
            <div
              ref={menuRef}
              className="ai-model-select__menu"
              style={menuStyle}
              role="menu"
              aria-label={t("settings.ai.model")}
              onKeyDown={handleMenuKeyDown}
            >
              {featured.map((model) => renderModel(model, false))}
              {others.length > 0 ? (
                <>
                  <div className="ai-model-select__separator" role="separator" />
                  <div
                    className="ai-model-select__more"
                    onMouseEnter={() => setMoreOpen(true)}
                  >
                    <button
                      ref={moreTriggerRef}
                      type="button"
                      role="menuitem"
                      aria-haspopup="menu"
                      aria-expanded={moreOpen}
                      className="ai-model-select__item"
                      onClick={() => setMoreOpen(true)}
                    >
                      <span className="ai-model-select__check" aria-hidden="true">
                        {others.some((model) => model.id === selected?.id) ? "✓" : ""}
                      </span>
                      <span className="ai-model-select__label">
                        {t("settings.ai.moreModels")}
                      </span>
                      <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M6 4L10 8L6 12" stroke="currentColor" strokeWidth="1.25" /></svg>
                    </button>
                    {moreOpen ? (
                      <div
                        ref={moreMenuRef}
                        className={`ai-model-select__menu ai-model-select__menu--more${moreOnRight ? " ai-model-select__menu--right" : ""}`}
                        style={{ width: MENU_WIDTH }}
                        role="menu"
                        aria-label={t("settings.ai.moreModels")}
                      >
                        {others.map((model) => renderModel(model, true))}
                      </div>
                    ) : null}
                  </div>
                </>
              ) : null}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}

export default AiModelSelect;
