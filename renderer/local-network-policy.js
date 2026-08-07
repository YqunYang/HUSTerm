(function exposeLocalNetworkPolicy(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.HUSTermLocalNetwork = api;
})(typeof globalThis === 'object' ? globalThis : this, () => {
  const LOCAL_SUFFIXES = ['.local', '.lan', '.home', '.internal'];
  const ACCESS_ERROR = /(?:No route to host|Network is unreachable|Host is down|EHOSTUNREACH|ENETUNREACH|Operation not permitted|\bEPERM\b)/i;
  const SSH_CONNECT_ERROR = /(?:^|[\r\n])ssh: connect to host [^\r\n]+: (?:No route to host|Network is unreachable|Host is down|Operation not permitted)(?=$|[\r\n])/i;

  function normalizeHost(value) {
    let host = String(value ?? '').trim().toLowerCase();
    const at = host.lastIndexOf('@');
    if (at >= 0) host = host.slice(at + 1);
    if (host.startsWith('[')) {
      const close = host.indexOf(']');
      return close > 0 ? host.slice(1, close) : host.slice(1);
    }
    if ((host.match(/:/g) || []).length === 1) host = host.split(':')[0];
    return host.replace(/\.$/, '').split('%')[0];
  }

  function parseIpv4(host) {
    if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return null;
    const octets = host.split('.').map(Number);
    return octets.every(value => value >= 0 && value <= 255) ? octets : null;
  }

  function isLocalIpv4(octets) {
    const [first, second] = octets;
    return first === 10
      || (first === 172 && second >= 16 && second <= 31)
      || (first === 192 && second === 168)
      || (first === 169 && second === 254)
      || (first === 100 && second >= 64 && second <= 127);
  }

  function isLocalIpv6(host) {
    if (!host.includes(':')) return false;
    const first = host.split(':')[0];
    const value = Number.parseInt(first || '0', 16);
    if (!Number.isInteger(value)) return false;
    return (value >= 0xfc00 && value <= 0xfdff) || (value >= 0xfe80 && value <= 0xfebf);
  }

  function isLocalNetworkHost(value) {
    const host = normalizeHost(value);
    if (!host || host === 'localhost' || host === '::1') return false;
    const ipv4 = parseIpv4(host);
    if (ipv4) return ipv4[0] !== 127 && isLocalIpv4(ipv4);
    if (isLocalIpv6(host)) return true;
    if (host.includes(':')) return false;
    return !host.includes('.') || LOCAL_SUFFIXES.some(suffix => host.endsWith(suffix));
  }

  function jumpHosts(value) {
    return String(value ?? '').split(',').map(normalizeHost).filter(Boolean);
  }

  function localNetworkTarget(input) {
    if (typeof input === 'string') return isLocalNetworkHost(input) ? normalizeHost(input) : '';
    if (!input || typeof input !== 'object') return '';
    if (input.proxyType && input.proxyType !== 'none') {
      const proxy = normalizeHost(input.proxyHost);
      return isLocalNetworkHost(proxy) ? proxy : '';
    }
    const firstJump = jumpHosts(input.jumpHost)[0];
    const firstHop = firstJump || normalizeHost(input.host);
    return isLocalNetworkHost(firstHop) ? firstHop : '';
  }

  function isLocalNetworkAccessError(error) {
    return ACCESS_ERROR.test(error?.message || String(error ?? ''));
  }

  function isSshConnectionAccessError(output) {
    return SSH_CONNECT_ERROR.test(String(output ?? '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, ''));
  }

  function localNetworkGuidance(input) {
    const target = localNetworkTarget(input);
    if (!target) return '';
    return `无法访问局域网目标 ${target}。请在“系统设置 → 隐私与安全性 → 本地网络”中允许 HUSTerm；若已允许，请确认 Mac 已接入对应局域网，或 VPN/Tailscale 已配置目标网段路由。`;
  }

  function explainConnectionError(error, input) {
    const message = error?.message || String(error ?? '连接失败');
    if (!isLocalNetworkAccessError(message) || !localNetworkTarget(input)) return message;
    return `${message}\n\n${localNetworkGuidance(input)}`;
  }

  return {
    normalizeHost,
    isLocalNetworkHost,
    jumpHosts,
    localNetworkTarget,
    isLocalNetworkAccessError,
    isSshConnectionAccessError,
    localNetworkGuidance,
    explainConnectionError
  };
});
