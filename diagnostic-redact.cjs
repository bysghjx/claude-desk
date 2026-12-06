function redactDiagnostic(value, {secrets = [], limit = 1500, tail = false} = {}) {
  let text = String(value ?? '');
  for (const secret of secrets) if (typeof secret === 'string' && secret.length >= 4) {
    text = text.split(secret).join('[已隐藏]');
  }
  text = text
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1[已隐藏]@')
    .replace(/(https?:\/\/[^\s?"'<>]+)\?[^\s"'<>]*/gi, '$1?[已隐藏]')
    .replace(/(https?:\/\/(?:127\.0\.0\.1|localhost):\d+\/)[a-f0-9]{48}\b/gi, '$1[已隐藏]')
    .replace(/(\b(?:set-cookie|cookie)\s*:\s*)[^\r\n]*/gi, '$1[已隐藏]')
    .replace(/((?<![\w-])["']?(?:authorization|proxy-authorization|cookie|set-cookie|(?:[\w-]*[-_])?(?:api[-_]?key|access[-_]?token|auth[-_]?token|refresh[-_]?token|client[-_]?secret|password))["']?[ \t]*[:=][ \t]*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:Bearer[ \t]+|Basic[ \t]+)?[^\s,;}]+)/gi, '$1[已隐藏]')
    .replace(/((?:Bearer|Basic)\s+)[A-Za-z0-9._~+\/=-]+/gi, '$1[已隐藏]')
    .replace(/\b(?:sk-[\w-]{12,}|gh[pousr]_[\w]{12,}|github_pat_[\w_]{12,})\b/g, '[已隐藏]');
  if (text.length <= limit) return text.trim();
  return tail ? '…\n'+text.slice(-(limit-2)).trimStart() : text.slice(0,limit-2).trimEnd()+'\n…';
}

module.exports = {redactDiagnostic};
