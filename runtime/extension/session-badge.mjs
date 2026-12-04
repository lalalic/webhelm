import {t} from "./i18n.mjs";
// Toolbar badge reports daemon-owned Sessions, not browser pool capacity.
export function sessionBadge({connected, sessionCount, offlineSites=0}) {
  const badge = baseBadge({connected,sessionCount});
  if (offlineSites > 0) return {...badge,color:'#ae3849',
    title:badge.title + (offlineSites===1?t("badge_one_site"," · $1 Keep Alive site offline",offlineSites):t("badge_sites"," · $1 Keep Alive sites offline",offlineSites))};
  return badge;
}

function baseBadge({connected,sessionCount}) {
  if (!connected) return {
    text: '!', color: '#667085', title: t("badge_offline","WebHelm — daemon offline or status stale"),
  };
  if (!Number.isInteger(sessionCount) || sessionCount < 0) return {
    text: '?', color: '#667085', title: t("badge_unknown","WebHelm — active session count unavailable"),
  };
  return {
    text: sessionCount > 99 ? '99+' : String(sessionCount),
    color: sessionCount === 0 ? '#667085' : '#345FD5',
    title: sessionCount===1?t("badge_one_session","WebHelm — $1 active Session",sessionCount):t("badge_sessions","WebHelm — $1 active Sessions",sessionCount),
  };
}
