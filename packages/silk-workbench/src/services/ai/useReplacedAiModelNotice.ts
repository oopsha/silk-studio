import { useEffect } from "react";
import { ConfigurationService } from "../../platform/configuration/configurationService";
import { I18nService } from "../../platform/i18n/i18nService";
import { AppNotificationService } from "../notifications/appNotificationService";

/** Tells the user once when the saved AI model was shut down and replaced at startup. */
export function useReplacedAiModelNotice(): void {
  useEffect(() => {
    let shown = false;
    function notify(): void {
      const replaced = ConfigurationService.getReplacedAiModel();
      if (shown || !replaced || !ConfigurationService.getValue("ai.enabled")) return;
      shown = true;
      I18nService.start();
      AppNotificationService.show(
        I18nService.t("settings.ai.modelReplaced")
          .replace("{from}", replaced.from)
          .replace("{to}", replaced.to),
        "info",
        12_000,
      );
    }
    notify();
    return ConfigurationService.onDidChange(notify);
  }, []);
}
