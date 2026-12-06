/**
 * 网络信息 𝕏 - Loon 自定义 DNS 魔改版
 * 基于 xream/net-lsp-x.js 架构改造
 * - 原生兼容 Loon [Argument] 对象传参 (select / switch / input)
 * - 支持预设 DoH (ali / tencent / cf / google) 与自定义 DoH JSON URL
 * - 支持在结果弹窗中展示所用 DNS 服务器、入口域名解析 IP / TTL / 耗时及可选测试域名
 */

const STORE_KEY = 'network-info-loon'
const LAST_EVENT_KEY = 'lastNetworkInfoEvent'

const DOH_PRESETS = {
  ali: { name: 'AliDNS', url: 'https://dns.alidns.com/resolve' },
  tencent: { name: 'DNSPod', url: 'https://doh.pub/resolve' },
  cf: { name: 'Cloudflare', url: 'https://cloudflare-dns.com/dns-query' },
  google: { name: 'Google', url: 'https://dns.google/resolve' },
}

const arg = parseArguments()
const IS_EVENT = detectEventMode(arg)
const IS_REQUEST = typeof $request !== 'undefined'
const IS_INTERACTION = !IS_EVENT && !IS_REQUEST

!(async () => {
  // 1. 切网事件开关与延迟
  if (IS_EVENT) {
    if (!isOn(arg.ENABLE_EVENT)) {
      console.log('[net-lsp-x] 切网自动通知已关闭，跳过执行')
      return $done()
    }
    const eventDelay = toNum(arg.EVENT_DELAY, 3)
    if (eventDelay > 0) {
      await wait(eventDelay * 1000)
    }
  }

  // 2. 提取本地 SSID / LAN 信息
  const { ssidLine, lanLine } = getLocalEnvInfo(arg)

  // 3. 提取 Loon 当前检测节点与入口地址（对应原版 getEntranceInfo）
  const { IP: rawEntrance, POLICY: targetNode } = getEntranceInfo()
  const dnsRouteNode = arg.DNS_ROUTE === 'PROXY' ? targetNode : 'DIRECT'

  // 4. 并发获取直连 IP、代理落地 IP（以及可选 IPv6 和额外测试域名 DNS）
  const tasks = [
    getDirectInfo(undefined, arg.DOMESTIC_IPv4),
    getProxyInfo(undefined, arg.LANDING_IPv4, targetNode),
    isOn(arg.IPv6) ? getDirectInfoIPv6() : Promise.resolve({ CN_IPv6: '' }),
    isOn(arg.IPv6) ? getProxyInfoIPv6(targetNode) : Promise.resolve({ PROXY_IPv6: '' }),
    arg.DNS_TEST_DOMAIN
      ? resolveDomain(arg.DNS_TEST_DOMAIN.trim(), dnsRouteNode)
      : Promise.resolve(null),
  ]

  const [
    { CN_IP = '', CN_INFO = '' } = {},
    { PROXY_IP = '', PROXY_INFO = '', PROXY_PRIVACY = '' } = {},
    { CN_IPv6 = '' } = {},
    { PROXY_IPv6 = '' } = {},
    testDnsRes,
  ] = await Promise.all(tasks)

  // 5. 切网事件防重复推送（与原版一致）
  if (IS_EVENT) {
    const last = readJson(LAST_EVENT_KEY) || {}
    const changed =
      CN_IP !== last.CN_IP ||
      CN_IPv6 !== last.CN_IPv6 ||
      PROXY_IP !== last.PROXY_IP ||
      PROXY_IPv6 !== last.PROXY_IPv6
    if (!changed) {
      console.log('[net-lsp-x] 网络信息未发生变化，跳过通知')
      return $done()
    }
    writeJson(LAST_EVENT_KEY, { CN_IP, PROXY_IP, CN_IPv6, PROXY_IPv6 })
  }

  // 6. 解析代理节点入口域名（使用用户选择的预设/自定义 DoH）
  let entranceIP = rawEntrance
  let entranceDomain = ''
  let entranceDnsRes = null

  if (rawEntrance) {
    if (!isIP(rawEntrance)) {
      entranceDomain = rawEntrance
      entranceDnsRes = await resolveDomain(rawEntrance, dnsRouteNode)
      if (entranceDnsRes.ok && entranceDnsRes.ip) {
        console.log(`[net-lsp-x] 入口域名解析: ${rawEntrance} ➟ ${entranceDnsRes.ip}`)
        entranceIP = entranceDnsRes.ip
      }
    }
  }

  // 7. 若入口 IP 与落地 IP 不同，查询入口归属地（保留原版 ¹ / ² 双源逻辑）
  let entranceBlock = ''
  if (entranceIP && isIP(entranceIP) && entranceIP !== PROXY_IP) {
    const entranceDelay = toNum(arg.ENTRANCE_DELAY, 0)
    if (entranceDelay > 0) await wait(entranceDelay * 1000)

    const [
      { CN_INFO: eInfo1 = '', isCN = false } = {},
      { PROXY_INFO: eInfo2 = '' } = {},
    ] = await Promise.all([
      getDirectInfo(entranceIP, arg.DOMESTIC_IPv4),
      getProxyInfo(entranceIP, arg.LANDING_IPv4, targetNode),
    ])

    if (eInfo1 && isCN) {
      entranceBlock = `入口: ${maskIP(entranceIP)}\n${maskAddr(eInfo1)}`
    }
    if (eInfo2) {
      if (entranceBlock) {
        entranceBlock = `${entranceBlock.replace(/^(.*?):/gim, '$1¹:')}\n${maskAddr(
          eInfo2.replace(/^(.*?):/gim, '$1²:')
        )}`
      } else {
        entranceBlock = `入口: ${maskIP(entranceIP)}\n${maskAddr(eInfo2)}`
      }
    }
    if (!entranceBlock) {
      entranceBlock = `入口: ${maskIP(entranceIP)}`
    }
  } else if (entranceDomain && entranceDnsRes && !entranceDnsRes.ok) {
    entranceBlock = `入口: ${maskDomain(entranceDomain)} (解析失败)`
  }

  // 8. 组装 DNS 详情展示块（新增核心功能）
  let dnsBlock = ''
  if (isOn(arg.SHOW_DNS)) {
    const dnsInfo = getActiveDnsMeta()
    const routeTag = arg.DNS_ROUTE === 'PROXY' ? `代理/${targetNode || '默认'}` : '直连'
    const dnsLines = [`DNS: ${dnsInfo.label} (${routeTag})`]

    if (entranceDomain) {
      if (entranceDnsRes && entranceDnsRes.ok) {
        const extraIps =
          entranceDnsRes.ips.length > 1
            ? ` (+${entranceDnsRes.ips.length - 1})`
            : ''
        dnsLines.push(
          `入口解析: ${maskDomain(entranceDomain)} ➟ ${maskIP(entranceDnsRes.ip)}${extraIps} (TTL ${entranceDnsRes.ttl}s · ${entranceDnsRes.ms}ms)`
        )
      } else {
        dnsLines.push(
          `入口解析: ${maskDomain(entranceDomain)} 失败 (${entranceDnsRes?.error || '未知错误'})`
        )
      }
    } else if (rawEntrance) {
      dnsLines.push(`入口解析: 节点地址为 IP，无需域名解析`)
    }

    if (arg.DNS_TEST_DOMAIN && testDnsRes) {
      const domain = arg.DNS_TEST_DOMAIN.trim()
      if (testDnsRes.ok) {
        const ipList = testDnsRes.ips.slice(0, 3).map((i) => maskIP(i)).join(', ')
        dnsLines.push(
          `域名测试: ${domain} ➟ ${ipList} (TTL ${testDnsRes.ttl}s · ${testDnsRes.ms}ms)`
        )
      } else {
        dnsLines.push(`域名测试: ${domain} 失败 (${testDnsRes.error})`)
      }
    }

    dnsBlock = `${dnsLines.join('\n')}\n\n`
  }

  // 9. 拼接最终输出（保持与 net-lsp-x.js 一致的阅读结构）
  const cnV6Line = CN_IPv6 && isIPv6(CN_IPv6) && isOn(arg.IPv6) ? `\n${maskIP(CN_IPv6)}` : ''
  const proxyV6Line = PROXY_IPv6 && isIPv6(PROXY_IPv6) && isOn(arg.IPv6) ? `\n${maskIP(PROXY_IPv6)}` : ''
  const cnInfoLine = CN_INFO ? `\n${maskAddr(CN_INFO)}` : ''
  const proxyInfoLine = PROXY_INFO ? `\n${maskAddr(PROXY_INFO)}` : ''
  const privacyLine = isOn(arg.PRIVACY) && PROXY_PRIVACY ? `\n${PROXY_PRIVACY}` : ''
  const entranceSection = entranceBlock ? `${entranceBlock}\n\n` : ''
  const policyText = targetNode
    ? `节点: ${targetNode === 'DIRECT' ? '直连' : maskAddr(targetNode)}`
    : ''

  let content =
    `${ssidLine}${lanLine}` +
    `IP: ${maskIP(CN_IP) || '-'}${cnV6Line}${cnInfoLine}\n\n` +
    `${dnsBlock}` +
    `${entranceSection}` +
    `落地 IP: ${maskIP(PROXY_IP) || '-'}${proxyV6Line}${proxyInfoLine}${privacyLine}`

  if (!IS_INTERACTION) {
    content += `\n执行时间: ${new Date().toTimeString().split(' ')[0]}`
  }

  // 10. 按运行模式输出结果
  if (IS_REQUEST) {
    return $done({
      response: {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=UTF-8' },
        body: JSON.stringify({ title: policyText || '网络信息 𝕏', content }, null, 2),
      },
    })
  }

  if (IS_EVENT) {
    const title = `🄳 ${maskIP(CN_IP) || '-'} 🅿 ${maskIP(PROXY_IP) || '-'}`
    const subtitle = maskAddr(CN_INFO.replace(/(位置|运营商).*?:/g, '').replace(/\n/g, ' ')).trim()
    $notification.post(title, subtitle || '网络已切换', content)
    return $done()
  }

  // Loon generic 交互弹窗：沿用原版 htmlMessage 样式
  const htmlBody = `\n${content}${
    policyText
      ? `\n\n${policyText.replace(
          /^(.*?:\s*)(.*)$/,
          '$1<span style="color: #467fcf">$2</span>'
        )}`
      : ''
  }`
    .replace(/^(.*?):/gim, '<span style="font-weight: bold">$1</span>:')
    .replace(/\n/g, '<br/>')

  $done({
    title: '网络信息 𝕏',
    htmlMessage: `<div style="font-family: -apple-system; font-size: 15px; line-height: 1.55;">${htmlBody}</div>`,
  })
})().catch((e) => {
  const msg = e?.message || String(e)
  console.log(`[net-lsp-x] 执行异常: ${msg}`)
  if (IS_INTERACTION) {
    $done({
      title: '网络信息 𝕏',
      htmlMessage: `<div style="font-family: -apple-system; color: #d93025;">查询失败：${msg}</div>`,
    })
  } else {
    $notification.post('网络信息 𝕏', '执行失败', msg)
    $done()
  }
})

// ==================== 自定义 DoH 域名解析 ====================

function getActiveDnsMeta() {
  const mode = String(arg.DNS || 'ali').toLowerCase()
  if (mode === 'custom') {
    const url = String(arg.CUSTOM_DNS_URL || '').trim()
    let shortHost = url
    try {
      const m = url.match(/^https?:\/\/([^/]+)/i)
      if (m) shortHost = m[1]
    } catch (_) {}
    return {
      mode: 'custom',
      label: url ? `自定义 (${shortHost})` : '自定义 (未填写地址)',
      url,
    }
  }
  const preset = DOH_PRESETS[mode] || DOH_PRESETS.ali
  return { mode, label: preset.name, url: preset.url }
}

async function resolveDomain(domain, node) {
  const meta = getActiveDnsMeta()
  if (!meta.url || !/^https?:\/\//i.test(meta.url)) {
    return { ok: false, error: 'DoH URL 无效，请检查 CUSTOM_DNS_URL' }
  }

  const sep = meta.url.includes('?') ? '&' : '?'
  const reqUrl = `${meta.url}${sep}name=${encodeURIComponent(domain)}&type=A`

  try {
    const res = await httpRequest({
      url: reqUrl,
      node,
      headers: {
        Accept: 'application/dns-json',
        'User-Agent': 'Loon-NetInfo-X/2.0',
      },
    })
    const json = JSON.parse(res.body)
    const answers = Array.isArray(json.Answer) ? json.Answer : []

    // 优先提取 type=1 (A 记录)，兼容回退到其他 IP 记录
    const aRecords = answers.filter((a) => a.type === 1 && isIPv4(a.data))
    const fallbackRecords = aRecords.length
      ? aRecords
      : answers.filter((a) => isIP(a.data))

    if (!fallbackRecords.length) {
      return {
        ok: false,
        ms: res.ms,
        error: `无 A 记录 (Status ${json.Status ?? '-'})`,
      }
    }

    return {
      ok: true,
      ip: fallbackRecords[0].data,
      ips: fallbackRecords.map((r) => r.data),
      ttl: fallbackRecords[0].TTL ?? '-',
      ms: res.ms,
    }
  } catch (e) {
    return { ok: false, error: e.message || String(e) }
  }
}

// ==================== 节点与本地环境提取 ====================

function getEntranceInfo() {
  let IP = ''
  let POLICY = ''
  try {
    if (typeof $environment !== 'undefined' && $environment.params) {
      const params = $environment.params
      if (typeof params === 'string') {
        POLICY = params
      } else if (typeof params === 'object') {
        IP = params.nodeInfo?.address || ''
        POLICY = params.node || ''
      }
    }
  } catch (e) {
    console.log(`[net-lsp-x] 获取节点入口失败: ${e.message}`)
  }
  return { IP, POLICY }
}

function getLocalEnvInfo(cfg) {
  let ssid = ''
  let lanV4 = ''
  let lanV6 = ''
  try {
    if (typeof $network !== 'undefined') {
      if (isOn(cfg.SSID)) ssid = $network.wifi?.ssid || ''
      if (isOn(cfg.LAN)) {
        lanV4 = $network.v4?.primaryAddress || ''
        if (isOn(cfg.IPv6)) lanV6 = $network.v6?.primaryAddress || ''
      }
    }
    if (!ssid && isOn(cfg.SSID) && typeof $config !== 'undefined' && $config.getConfig) {
      const conf = JSON.parse($config.getConfig() || '{}')
      ssid = conf.ssid || ''
    }
  } catch (_) {}

  const ssidLine = ssid ? `SSID: ${ssid}\n\n` : ''
  const lanParts = [lanV4, lanV6 ? maskIP(lanV6) : ''].filter(Boolean)
  const lanLine = lanParts.length ? `LAN: ${lanParts.join(' ')}\n\n` : ''
  return { ssidLine, lanLine }
}

// ==================== 国内 IP 查询 (强制 DIRECT) ====================

async function getDirectInfo(ip, provider = 'spcn') {
  const node = 'DIRECT'
  const flagCN = isOn(arg.FLAG) ? '🇨🇳 ' : ''

  try {
    if (provider === 'spcn') {
      const url = ip
        ? `https://api-v3.speedtest.cn/ip?ip=${encodeURIComponent(ip)}`
        : 'https://forge.speedtest.cn/api/location/info'
      const res = await httpRequest({ url, node })
      const json = JSON.parse(res.body)
      const d = ip ? json.data : json
      const outIp = ip || d.ip || ''
      const country = d.country || ''
      const isCN = country.includes('中国')
      const loc = uniqJoin([d.country, d.province, d.city, d.distinct || d.district])
      const isp = d.isp || d.operator || ''
      const lines = []
      if (loc) lines.push(`位置: ${isCN ? flagCN : ''}${loc}`)
      if (isp) lines.push(`运营商: ${isp}`)
      return { CN_IP: outIp, CN_INFO: lines.join('\n'), isCN }
    }

    if (provider === 'ipip') {
      const url = ip
        ? `https://myip.ipip.net/json?ip=${encodeURIComponent(ip)}`
        : 'https://myip.ipip.net/json'
      const res = await httpRequest({ url, node })
      const json = JSON.parse(res.body)
      const arr = json.data?.location || []
      const isCN = (arr[0] || '').includes('中国')
      const loc = uniqJoin(arr.slice(0, 4))
      const isp = arr[4] || ''
      const lines = []
      if (loc) lines.push(`位置: ${isCN ? flagCN : ''}${loc}`)
      if (isp) lines.push(`运营商: ${isp}`)
      return { CN_IP: json.data?.ip || ip || '', CN_INFO: lines.join('\n'), isCN }
    }

    if (provider === 'bilibili') {
      const url = ip
        ? `https://api.live.bilibili.com/ip_service/v1/ip_service/get_ip_addr?ip=${encodeURIComponent(ip)}`
        : 'https://api.live.bilibili.com/xlive/web-room/v1/index/getIpInfo'
      const res = await httpRequest({ url, node })
      const d = JSON.parse(res.body).data || {}
      const isCN = (d.country || '').includes('中国')
      const loc = uniqJoin([d.country, d.province, d.city])
      const lines = []
      if (loc) lines.push(`位置: ${isCN ? flagCN : ''}${loc}`)
      if (d.isp) lines.push(`运营商: ${d.isp}`)
      return { CN_IP: d.addr || ip || '', CN_INFO: lines.join('\n'), isCN }
    }

    if (provider === '126') {
      const url = ip
        ? `https://ipservice.ws.126.net/locate/api/getLocByIp?ip=${encodeURIComponent(ip)}`
        : 'https://ipservice.ws.126.net/locate/api/getLocByIp'
      const res = await httpRequest({ url, node })
      const d = JSON.parse(res.body).result || {}
      const isCN = (d.country || '').includes('中国')
      const loc = uniqJoin([d.country, d.province, d.city])
      const isp = d.operator || d.company || ''
      const lines = []
      if (loc) lines.push(`位置: ${isCN ? flagCN : ''}${loc}`)
      if (isp) lines.push(`运营商: ${isp}`)
      return { CN_IP: d.ip || ip || '', CN_INFO: lines.join('\n'), isCN }
    }

    if (provider === 'cip') {
      const url = `http://cip.cc/${ip ? encodeURIComponent(ip) : ''}`
      const res = await httpRequest({
        url,
        node,
        headers: { 'User-Agent': 'curl/7.79.1' },
      })
      const ipMatch = res.body.match(/IP\s*[:：]\s*(\S+)/)
      const addrMatch = res.body.match(/地址\s*[:：]\s*(.+)/)
      const ispMatch = res.body.match(/运营商\s*[:：]\s*(.+)/)
      const addr = (addrMatch?.[1] || '').trim()
      const isCN = addr.includes('中国')
      const lines = []
      if (addr) lines.push(`位置: ${isCN ? flagCN : ''}${addr}`)
      if (ispMatch?.[1]?.trim()) lines.push(`运营商: ${ispMatch[1].trim()}`)
      return { CN_IP: ipMatch?.[1] || ip || '', CN_INFO: lines.join('\n'), isCN }
    }

    if (provider === 'youdao') {
      const url = ip
        ? `https://foundation-ipv4.youdao.com/geo/ip?ip=${encodeURIComponent(ip)}`
        : 'https://foundation-ipv4.youdao.com/geo/ip'
      const res = await httpRequest({ url, node })
      const d = JSON.parse(res.body)
      const isCN = (d.country || '').includes('中国')
      const loc = uniqJoin([d.country, d.province, d.city])
      const lines = []
      if (loc) lines.push(`位置: ${isCN ? flagCN : ''}${loc}`)
      if (d.isp) lines.push(`运营商: ${d.isp}`)
      return { CN_IP: d.ip || ip || '', CN_INFO: lines.join('\n'), isCN }
    }

    if (provider === 'netart') {
      const url = ip
        ? `https://ip.netart.cn/${encodeURIComponent(ip)}`
        : 'https://ipv4.netart.cn/'
      const res = await httpRequest({ url, node })
      const d = JSON.parse(res.body)
      const country = d.country?.name || ''
      const isCN = country.includes('中国')
      const loc = uniqJoin([country, d.regions?.join(' ')])
      const isp = d.as?.info || d.as?.name || ''
      const lines = []
      if (loc) lines.push(`位置: ${isCN ? flagCN : ''}${loc}`)
      if (isp) lines.push(`运营商: ${isp}`)
      return { CN_IP: d.ip || ip || '', CN_INFO: lines.join('\n'), isCN }
    }

    // pingan 及默认回退
    const url = ip
      ? `https://rmb.pingan.com.cn/itam/mas/linden/ip/request?ip=${encodeURIComponent(ip)}`
      : 'https://rmb.pingan.com.cn/itam/mas/linden/ip/request'
    const res = await httpRequest({ url, node })
    const d = JSON.parse(res.body).data || {}
    const isCN = (d.country || '').includes('中国')
    const loc = uniqJoin([d.country, d.province, d.city])
    const lines = []
    if (loc) lines.push(`位置: ${isCN ? flagCN : ''}${loc}`)
    if (d.isp) lines.push(`运营商: ${d.isp}`)
    return { CN_IP: d.ip || ip || '', CN_INFO: lines.join('\n'), isCN }
  } catch (e) {
    console.log(`[net-lsp-x] 国内接口(${provider})查询失败: ${e.message}`)
    // 若首选失败且不是 ipip，自动降级到 ipip 保证有输出
    if (provider !== 'ipip') {
      return getDirectInfo(ip, 'ipip')
    }
    return { CN_IP: ip || '', CN_INFO: `查询失败: ${e.message}`, isCN: false }
  }
}

// ==================== 落地 IP 查询 (走当前节点) ====================

async function getProxyInfo(ip, provider = 'ipapi', node = '') {
  try {
    let outIp = ip || ''
    let cc = ''
    let loc = ''
    let isp = ''
    let asn = ''
    let org = ''
    let privacy = ''

    if (provider === 'ipsb') {
      const url = ip
        ? `https://api-ipv4.ip.sb/geoip/${encodeURIComponent(ip)}`
        : 'https://api-ipv4.ip.sb/geoip'
      const res = await httpRequest({ url, node })
      const d = JSON.parse(res.body)
      outIp = d.ip || outIp
      cc = d.country_code || ''
      loc = uniqJoin([d.country, d.region, d.city])
      isp = d.isp || ''
      asn = d.asn ? `AS${d.asn}` : ''
      org = d.organization || ''
    } else if (provider === 'ipwhois') {
      const url = `https://ipwho.is/${ip ? encodeURIComponent(ip) : ''}?lang=zh-CN`
      const res = await httpRequest({ url, node })
      const d = JSON.parse(res.body)
      outIp = d.ip || outIp
      cc = d.country_code || ''
      loc = uniqJoin([d.country, d.region, d.city])
      isp = d.connection?.isp || ''
      asn = d.connection?.asn ? `AS${d.connection.asn}` : ''
      org = d.connection?.org || ''
    } else if (provider === 'ipapiis') {
      const url = `https://api.ipapi.is/${ip ? `?q=${encodeURIComponent(ip)}` : ''}`
      const res = await httpRequest({ url, node })
      const d = JSON.parse(res.body)
      outIp = d.ip || outIp
      cc = d.location?.country_code || ''
      loc = uniqJoin([d.location?.country, d.location?.state, d.location?.city])
      isp = d.company?.name || d.asn?.org || ''
      asn = d.asn?.asn ? `AS${d.asn.asn}` : ''
      org = d.asn?.org || d.company?.name || ''
      const tags = []
      if (d.is_datacenter) tags.push('机房')
      if (d.is_vpn) tags.push('VPN')
      if (d.is_proxy) tags.push('代理')
      if (d.is_tor) tags.push('Tor')
      if (d.is_abuser) tags.push('滥用')
      if (d.company?.type) tags.push(`类型:${d.company.type}`)
      if (tags.length) privacy = `风控: ${tags.join(' / ')}`
    } else if (provider === 'ipinfo') {
      const token = String(arg.LANDING_IPv4_KEY || '').split(',')[0].trim()
      const url = `https://ipinfo.io/${ip ? `${encodeURIComponent(ip)}/` : ''}json${
        token ? `?token=${encodeURIComponent(token)}` : ''
      }`
      const res = await httpRequest({ url, node })
      const d = JSON.parse(res.body)
      outIp = d.ip || outIp
      cc = d.country || ''
      loc = uniqJoin([d.country, d.region, d.city])
      if (d.org) {
        const m = d.org.match(/^(AS\d+)\s*(.*)$/)
        asn = m ? m[1] : ''
        org = m ? m[2] : d.org
        isp = org
      }
    } else {
      // 默认 ipapi (ip-api.com)
      const url = `http://ip-api.com/json/${ip ? encodeURIComponent(ip) : ''}?lang=zh-CN&fields=status,message,country,countryCode,regionName,city,isp,org,as,query`
      const res = await httpRequest({ url, node })
      const d = JSON.parse(res.body)
      if (d.status !== 'success') throw new Error(d.message || 'ip-api error')
      outIp = d.query || outIp
      cc = d.countryCode || ''
      loc = uniqJoin([d.country, d.regionName, d.city])
      isp = d.isp || ''
      asn = d.as ? d.as.split(' ')[0] : ''
      org = d.org || ''
    }

    const flag = isOn(arg.FLAG) && cc ? `${countryCodeToFlag(cc)} ` : ''
    const lines = []
    if (loc) lines.push(`位置: ${flag}${loc}`)
    if (isp) lines.push(`运营商: ${isp}`)
    if (isOn(arg.ASN) && asn) lines.push(`ASN: ${asn}`)
    if (isOn(arg.ORG) && org) lines.push(`ORG: ${org}`)

    return { PROXY_IP: outIp, PROXY_INFO: lines.join('\n'), PROXY_PRIVACY: privacy }
  } catch (e) {
    console.log(`[net-lsp-x] 落地接口(${provider})查询失败: ${e.message}`)
    if (provider !== 'ipsb') {
      return getProxyInfo(ip, 'ipsb', node)
    }
    return { PROXY_IP: ip || '', PROXY_INFO: `查询失败: ${e.message}`, PROXY_PRIVACY: '' }
  }
}

async function getDirectInfoIPv6() {
  try {
    const res = await httpRequest({ url: 'https://6.ipw.cn', node: 'DIRECT' })
    const ip = res.body.trim()
    return { CN_IPv6: isIPv6(ip) ? ip : '' }
  } catch (_) {
    return { CN_IPv6: '' }
  }
}

async function getProxyInfoIPv6(node) {
  try {
    const res = await httpRequest({ url: 'https://api-ipv6.ip.sb/ip', node })
    const ip = res.body.trim()
    return { PROXY_IPv6: isIPv6(ip) ? ip : '' }
  } catch (_) {
    return { PROXY_IPv6: '' }
  }
}

// ==================== HTTP 请求（带重试与毫秒超时） ====================

async function httpRequest({ url, headers = {}, node = '' }) {
  const timeoutMs = Math.max(1000, toNum(arg.TIMEOUT, 6) * 1000)
  const maxRetries = Math.max(0, Math.floor(toNum(arg.RETRIES, 1)))
  let lastErr = null

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await new Promise((resolve, reject) => {
        const start = Date.now()
        const opts = {
          url,
          headers: { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', ...headers },
          timeout: timeoutMs,
        }
        if (node) opts.node = node

        $httpClient.get(opts, (error, response, data) => {
          const ms = Date.now() - start
          if (error) return reject(new Error(String(error)))
          if (response && response.status >= 400) {
            return reject(new Error(`HTTP ${response.status}`))
          }
          resolve({ status: response?.status || 200, body: String(data || ''), ms })
        })
      })
    } catch (e) {
      lastErr = e
      if (attempt < maxRetries) await wait(500)
    }
  }
  throw lastErr
}

// ==================== 参数解析与工具函数 ====================

function parseArguments() {
  const defaults = {
    DNS: 'ali',
    CUSTOM_DNS_URL: '',
    DNS_ROUTE: 'DIRECT',
    DNS_TEST_DOMAIN: '',
    SHOW_DNS: true,
    DOMESTIC_IPv4: 'spcn',
    LANDING_IPv4: 'ipapi',
    LANDING_IPv4_KEY: '',
    IPv6: false,
    FLAG: true,
    ASN: true,
    ORG: false,
    PRIVACY: false,
    SSID: false,
    LAN: false,
    MASK: false,
    ENABLE_EVENT: false,
    EVENT_DELAY: 3,
    ENTRANCE_DELAY: 0,
    TIMEOUT: 6,
    RETRIES: 1,
  }

  let parsed = {}
  if (typeof $argument !== 'undefined' && $argument !== null) {
    if (typeof $argument === 'object') {
      // Loon [Argument] 原生对象格式
      parsed = { ...$argument }
    } else if (typeof $argument === 'string' && $argument.trim()) {
      // 兼容 Surge / 旧版 querystring 格式
      $argument.split('&').forEach((pair) => {
        const idx = pair.indexOf('=')
        if (idx > 0) {
          parsed[decodeURIComponent(pair.slice(0, idx).trim())] = decodeURIComponent(
            pair.slice(idx + 1).trim()
          )
        }
      })
    }
  }

  // 合并本地持久化配置（如通过 BoxJs 等写入）
  const stored = readJson(STORE_KEY) || {}
  let merged = { ...defaults, ...parsed, ...stored }

  // 兼容 http-request URL 查询参数覆盖
  if (typeof $request !== 'undefined' && $request.url) {
    const qIdx = $request.url.indexOf('?')
    if (qIdx !== -1) {
      $request.url
        .slice(qIdx + 1)
        .split('&')
        .forEach((pair) => {
          const idx = pair.indexOf('=')
          if (idx > 0) {
            merged[decodeURIComponent(pair.slice(0, idx))] = decodeURIComponent(
              pair.slice(idx + 1)
            )
          }
        })
    }
  }

  return merged
}

function detectEventMode(cfg) {
  if (cfg.TYPE === 'EVENT') return true
  if (typeof $script !== 'undefined' && $script.name && $script.name.includes('变化')) {
    return true
  }
  return false
}

function isOn(val) {
  if (typeof val === 'boolean') return val
  if (typeof val === 'number') return val === 1
  return ['1', 'true', 'yes', 'on'].includes(String(val ?? '').trim().toLowerCase())
}

function toNum(val, fallback) {
  const n = parseFloat(val)
  return Number.isFinite(n) ? n : fallback
}

function isIPv4(str) {
  return /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(str)
}

function isIPv6(str) {
  return typeof str === 'string' && str.includes(':') && /^[0-9a-fA-F:]+$/.test(str)
}

function isIP(str) {
  return isIPv4(str) || isIPv6(str)
}

function maskIP(ip) {
  if (!ip) return ''
  if (!isOn(arg.MASK)) return ip
  if (isIPv4(ip)) {
    const p = ip.split('.')
    return `${p[0]}.${p[1]}.*.*`
  }
  if (isIPv6(ip)) {
    const p = ip.split(':')
    return `${p.slice(0, 2).join(':')}:*:*:${p.slice(-1)[0]}`
  }
  return ip
}

function maskDomain(domain) {
  if (!domain || !isOn(arg.MASK)) return domain
  const parts = domain.split('.')
  if (parts.length <= 2) return `***.${parts[parts.length - 1]}`
  return `${parts[0].slice(0, 2)}***.${parts.slice(-2).join('.')}`
}

function maskAddr(text) {
  if (!text || !isOn(arg.MASK)) return text
  return text.replace(/([\u4e00-\u9fa5]{2,})(市|区|县)/g, '**$2')
}

function uniqJoin(arr) {
  return [...new Set(arr.map((s) => String(s || '').trim()).filter(Boolean))].join(' ')
}

function countryCodeToFlag(cc) {
  const code = String(cc || '').trim().toUpperCase()
  if (!/^[A-Z]{2}$/.test(code)) return ''
  return String.fromCodePoint(...[...code].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65))
}

function readJson(key) {
  try {
    const raw = $persistentStore.read(key)
    return raw ? JSON.parse(raw) : null
  } catch (_) {
    return null
  }
}

function writeJson(key, obj) {
  try {
    $persistentStore.write(JSON.stringify(obj), key)
  } catch (_) {}
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
