// Toolbar badge reports daemon-owned Sessions, not browser pool capacity.
export function sessionBadge({connected, sessionCount, offlineSites=0}) {
  const badge = baseBadge({connected,sessionCount});
  if (offlineSites > 0) return {...badge,color:'#ae3849',
    title:badge.title + ` · ${offlineSites} Keep Alive site${offlineSites===1?'':'s'} offline`};
  return badge;
}

function baseBadge({connected,sessionCount}) {
  if (!connected) return {
    text: '!', color: '#667085', title: 'WebHelm — daemon offline or status stale',
  };
  if (!Number.isInteger(sessionCount) || sessionCount < 0) return {
    text: '?', color: '#667085', title: 'WebHelm — active session count unavailable',
  };
  return {
    text: sessionCount > 99 ? '99+' : String(sessionCount),
    color: sessionCount === 0 ? '#667085' : '#345FD5',
    title: `WebHelm — ${sessionCount} active Session${sessionCount === 1 ? '' : 's'}`,
  };
}
