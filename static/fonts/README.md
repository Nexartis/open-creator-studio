# Packaged editor fonts

The editor ships 48 styles: regular, italic, bold, and bold italic for 12
families. All source fonts come from the official Google Fonts repository and
are licensed under the SIL Open Font License 1.1. Family licenses are preserved
in `licenses/`.

Variable source fonts were instantiated at weights 400 and 700 so FFmpeg and
the browser use the same deterministic files offline. See `fonts.css` for the
complete catalog.

Noto Sans Thai is also shipped as a hidden variable-font fallback. It does not
add another editor choice; it is selected only when Showrunner metadata contains
Thai glyphs so multilingual labels remain portable and deterministic.

Source: https://github.com/google/fonts
