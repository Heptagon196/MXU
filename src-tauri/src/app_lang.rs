//! Unified global display language state for the Rust backend, system tray,
//! Windows startup dialogs, and Chaldea Wiki formatters.

use std::sync::RwLock;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AppLang {
    ZhCn,
    ZhTw,
    EnUs,
    JaJp,
    KoKr,
}

static ACTIVE_LANG: RwLock<Option<AppLang>> = RwLock::new(None);

impl AppLang {
    /// Canonical BCP-47 language tag matching frontend i18next locales.
    pub fn code(self) -> &'static str {
        match self {
            AppLang::ZhCn => "zh-CN",
            AppLang::ZhTw => "zh-TW",
            AppLang::EnUs => "en-US",
            AppLang::JaJp => "ja-JP",
            AppLang::KoKr => "ko-KR",
        }
    }

    /// Parse a user/frontend language tag (`"system"`, `"zh-CN"`, `"zh-TW"`, `"en-US"`, `"ja-JP"`, `"ko-KR"`,
    /// or shorthand variants like `"zh"`, `"ja"`, `"ko"`, `"en"`, `"zh-Hant"`).
    pub fn parse(raw: &str) -> Self {
        let norm = raw.trim().replace('_', "-").to_ascii_lowercase();
        if norm.is_empty() || norm == "system" || norm == "auto" {
            return system_app_lang();
        }
        if norm.starts_with("zh") {
            if norm.contains("tw")
                || norm.contains("hk")
                || norm.contains("mo")
                || norm.contains("hant")
            {
                return AppLang::ZhTw;
            }
            return AppLang::ZhCn;
        }
        if norm.starts_with("ja") || norm == "jp" {
            return AppLang::JaJp;
        }
        if norm.starts_with("ko") || norm == "kr" {
            return AppLang::KoKr;
        }
        if norm.starts_with("en") || norm == "na" {
            return AppLang::EnUs;
        }
        AppLang::EnUs
    }

    /// Whether this locale uses Chinese (Simplified or Traditional).
    pub fn is_chinese(self) -> bool {
        matches!(self, AppLang::ZhCn | AppLang::ZhTw)
    }

    /// Pick the localized string for this language.
    #[inline]
    pub fn pick(
        self,
        zh_cn: &'static str,
        zh_tw: &'static str,
        en_us: &'static str,
        ja_jp: &'static str,
        ko_kr: &'static str,
    ) -> &'static str {
        match self {
            AppLang::ZhCn => zh_cn,
            AppLang::ZhTw => zh_tw,
            AppLang::EnUs => en_us,
            AppLang::JaJp => ja_jp,
            AppLang::KoKr => ko_kr,
        }
    }
}

/// Detect the host OS UI language (`GetUserDefaultUILanguage` on Windows, `LC_ALL`/`LANG` elsewhere).
pub fn system_app_lang() -> AppLang {
    #[cfg(windows)]
    {
        use windows::Win32::Globalization::GetUserDefaultUILanguage;
        let lang_id = unsafe { GetUserDefaultUILanguage() };
        let primary = lang_id & 0x3ff;
        let sub = lang_id >> 10;
        const LANG_CHINESE: u16 = 0x04;
        const LANG_JAPANESE: u16 = 0x11;
        const LANG_KOREAN: u16 = 0x12;
        // Traditional Chinese sublanguages: Taiwan (0x01), Hong Kong (0x03), Macau (0x05)
        const TRADITIONAL_SUBLANGS: [u16; 3] = [0x01, 0x03, 0x05];
        match primary {
            LANG_CHINESE if TRADITIONAL_SUBLANGS.contains(&sub) => AppLang::ZhTw,
            LANG_CHINESE => AppLang::ZhCn,
            LANG_JAPANESE => AppLang::JaJp,
            LANG_KOREAN => AppLang::KoKr,
            _ => AppLang::EnUs,
        }
    }
    #[cfg(not(windows))]
    {
        for key in ["LC_ALL", "LC_MESSAGES", "LANG"] {
            if let Ok(val) = std::env::var(key) {
                let trimmed = val.trim();
                if !trimmed.is_empty() && !trimmed.eq_ignore_ascii_case("C") && !trimmed.eq_ignore_ascii_case("POSIX") {
                    let base = trimmed.split('.').next().unwrap_or(trimmed);
                    return AppLang::parse(base);
                }
            }
        }
        AppLang::EnUs
    }
}

/// Read the active application language (falls back to OS UI language before config loads).
pub fn current_app_lang() -> AppLang {
    ACTIVE_LANG
        .read()
        .ok()
        .and_then(|slot| *slot)
        .unwrap_or_else(system_app_lang)
}

/// Pick a localized static string using the active application language.
#[inline]
pub fn tr(
    zh_cn: &'static str,
    zh_tw: &'static str,
    en_us: &'static str,
    ja_jp: &'static str,
    ko_kr: &'static str,
) -> &'static str {
    current_app_lang().pick(zh_cn, zh_tw, en_us, ja_jp, ko_kr)
}

/// Set the active application language from a setting value (`"system"` or BCP-47 tag).
/// Returns the resolved concrete `AppLang`.
pub fn set_active_app_lang(raw: &str) -> AppLang {
    let resolved = AppLang::parse(raw);
    if let Ok(mut slot) = ACTIVE_LANG.write() {
        *slot = Some(resolved);
    }
    resolved
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_all_five_locales_and_variants() {
        assert_eq!(AppLang::parse("zh-CN"), AppLang::ZhCn);
        assert_eq!(AppLang::parse("zh_Hans"), AppLang::ZhCn);
        assert_eq!(AppLang::parse("zh-TW"), AppLang::ZhTw);
        assert_eq!(AppLang::parse("zh-HK"), AppLang::ZhTw);
        assert_eq!(AppLang::parse("zh-Hant"), AppLang::ZhTw);
        assert_eq!(AppLang::parse("en-US"), AppLang::EnUs);
        assert_eq!(AppLang::parse("en"), AppLang::EnUs);
        assert_eq!(AppLang::parse("ja-JP"), AppLang::JaJp);
        assert_eq!(AppLang::parse("ja"), AppLang::JaJp);
        assert_eq!(AppLang::parse("ko-KR"), AppLang::KoKr);
        assert_eq!(AppLang::parse("ko"), AppLang::KoKr);
        assert_eq!(AppLang::parse("fr-FR"), AppLang::EnUs);
    }

    #[test]
    fn canonical_codes_match_frontend_locales() {
        assert_eq!(AppLang::ZhCn.code(), "zh-CN");
        assert_eq!(AppLang::ZhTw.code(), "zh-TW");
        assert_eq!(AppLang::EnUs.code(), "en-US");
        assert_eq!(AppLang::JaJp.code(), "ja-JP");
        assert_eq!(AppLang::KoKr.code(), "ko-KR");
    }
}
