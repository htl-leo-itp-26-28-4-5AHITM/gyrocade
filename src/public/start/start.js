import { bindLanguageSwitch, translatePage } from '/shared/i18n.js';

// Start page on laptops: open a room on this screen, or join one. Phones go straight to /play.
translatePage();
bindLanguageSwitch(document.getElementById('lang-switch'));
