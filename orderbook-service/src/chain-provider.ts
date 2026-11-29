import { axios, Common, scrypt, TokenProto } from './core-bridge'

const { mvc } = scrypt

function canonicalV10TxId(tx: any): string {
  if (tx.version === 10) {
    const info = Common.getTxidInfo(tx)
    return mvc.crypto.Hash.sha256sha256(Buffer.from(info.txHeader, 'hex')).reverse().toString('hex')
  }
  return tx.id
}

export interface MvcUtxo {
  txid: string
  vout: number
  satoshis: number
  scriptHex: string
}

export interface TokenUtxo {
  txid: string
  vout: number
  satoshis: number
  scriptHex: string
  tokenAmount: bigint
  tokenID: string
  tokenCodeHash: string
}

export interface AddressTxSummary {
  txid: string
  time: number
  height: number
}

export interface ChainProvider {
  getRawTx(txid: string): Promise<string>
  broadcastTx(txHex: string): Promise<string>
  getMvcUtxos(address: string): Promise<MvcUtxo[]>
  getTokenUtxos(address: string, tokenCodeHash: string, tokenID: string): Promise<TokenUtxo[]>
  getRecentAddressTxs?(address: string, limit?: number): Promise<AddressTxSummary[]>
  isOutpointRecentlySpent?(txid: string, vout: number): boolean
}

/**
 * Normalize Metalet API base so both:
 *   - https://www.metalet.space/wallet-api
 *   - https://www.metalet.space/wallet-api/v4/mvc
 * resolve consistently to .../v4/mvc.
 */
function normalizeMetaletMvcBase(rawBase: string): string {
  const trimmed = rawBase.replace(/\/+$/, '')
  if (!trimmed) return 'https://www.metalet.space/wallet-api/v4/mvc'
  if (/\/v4\/mvc$/i.test(trimmed)) return trimmed
  if (/\/v3$/i.test(trimmed)) return trimmed.replace(/\/v3$/i, '/v4/mvc')
  return `${trimmed}/v4/mvc`
}

async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let nextIdx = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const idx = nextIdx++
      if (idx >= items.length) break
      results[idx] = await worker(items[idx])
    }
  })
  await Promise.all(runners)
  return results
}

/**
 * Production ChainProvider backed by Higun (/mvc/tx/:txid/raw, /mvc/broadcast, /utxos),
 * local FT UTXO indexer (/ft/utxos), and Metalet Wallet API v4
 * (/v4/mvc/address/utxo-list, /tx/raw, /tx/broadcast, /address/contract/ft/tx-list).
 */
export class HigunChainProvider implements ChainProvider {
  private readonly higunUrl: string
  private readonly ftIndexerUrl: string
  private readonly metaletMvcBase: string
  private readonly net: 'livenet' | 'testnet'
  private readonly txCache = new Map<string, string>()
  // 0-conf UTXO overlay (15m TTL to span MVC's ~10m block interval) so back-to-back transactions
  // (e.g. rapid Market Sell -> Market Buy, Cross & Post Limit, or multi-batch sweeps) immediately
  // exclude just-spent inputs and see newly created change/proceeds even before indexer/Metalet catch up.
  private readonly recentSpent = new Map<string, number>()
  private readonly recentMvcOutputs = new Map<string, Array<MvcUtxo & { expiresAt: number }>>()
  private readonly recentTokenOutputs = new Map<string, Array<TokenUtxo & { expiresAt: number }>>()
  private static readonly ZERO_CONF_TTL_MS = 15 * 60_000
  private static readonly MAX_OVERLAY_ENTRIES = 10_000

  constructor(opts: {
    higunUrl: string
    ftIndexerUrl?: string
    metaletApiBase: string
    net: 'livenet' | 'testnet'
  }) {
    this.higunUrl = opts.higunUrl.replace(/\/+$/, '')
    this.ftIndexerUrl = (opts.ftIndexerUrl || '').replace(/\/+$/, '')
    this.metaletMvcBase = normalizeMetaletMvcBase(opts.metaletApiBase)
    this.net = opts.net
  }

  private pruneZeroConfOverlay(): void {
    const now = Date.now()
    for (const [k, exp] of this.recentSpent.entries()) {
      if (now > exp) this.recentSpent.delete(k)
    }
    if (this.recentSpent.size > HigunChainProvider.MAX_OVERLAY_ENTRIES) {
      const overflow = this.recentSpent.size - HigunChainProvider.MAX_OVERLAY_ENTRIES
      let removed = 0
      for (const k of this.recentSpent.keys()) {
        this.recentSpent.delete(k)
        if (++removed >= overflow) break
      }
    }
    for (const [k, arr] of this.recentMvcOutputs.entries()) {
      const kept = arr.filter((u) => now <= u.expiresAt && !this.recentSpent.has(`${u.txid.toLowerCase()}:${u.vout}`))
      if (kept.length > 0) this.recentMvcOutputs.set(k, kept)
      else this.recentMvcOutputs.delete(k)
    }
    for (const [k, arr] of this.recentTokenOutputs.entries()) {
      const kept = arr.filter((u) => now <= u.expiresAt && !this.recentSpent.has(`${u.txid.toLowerCase()}:${u.vout}`))
      if (kept.length > 0) this.recentTokenOutputs.set(k, kept)
      else this.recentTokenOutputs.delete(k)
    }
  }

  private recordBroadcastedTx(tx: any, canonTxid: string): void {
    const expiresAt = Date.now() + HigunChainProvider.ZERO_CONF_TTL_MS
    const normTxid = canonTxid.toLowerCase()
    const legacyTxid = String(tx.id || '').toLowerCase()

    for (const inp of tx.inputs || []) {
      const prevHex = Buffer.isBuffer(inp.prevTxId)
        ? inp.prevTxId.toString('hex').toLowerCase()
        : String(inp.prevTxId || '').toLowerCase()
      if (prevHex) {
        this.recentSpent.set(`${prevHex}:${inp.outputIndex}`, expiresAt)
      }
    }

    for (let vout = 0; vout < (tx.outputs || []).length; vout++) {
      const output = tx.outputs[vout]
      if (!output || !output.script) continue
      const scriptBuf: Buffer = output.script.toBuffer()
      // 1) Standard P2PKH SPACE output (OP_DUP OP_HASH160 <20B> OP_EQUALVERIFY OP_CHECKSIG)
      if (
        scriptBuf.length === 25 &&
        scriptBuf[0] === 0x76 &&
        scriptBuf[1] === 0xa9 &&
        scriptBuf[2] === 0x14 &&
        scriptBuf[23] === 0x88 &&
        scriptBuf[24] === 0xac &&
        output.satoshis > 0
      ) {
        const addrHashHex = scriptBuf.subarray(3, 23).toString('hex').toLowerCase()
        const list = this.recentMvcOutputs.get(addrHashHex) || []
        const key = `${normTxid}:${vout}`
        if (!list.some((u) => `${u.txid.toLowerCase()}:${u.vout}` === key)) {
          list.push({
            txid: normTxid,
            vout,
            satoshis: Number(output.satoshis),
            scriptHex: scriptBuf.toString('hex'),
            expiresAt,
          })
          this.recentMvcOutputs.set(addrHashHex, list)
        }
        continue
      }

      // 2) MetaContract FT Token output
      if (scriptBuf.length >= TokenProto.DATA_LEN + 20) {
        try {
          const outTokenID = TokenProto.getTokenID(scriptBuf).toString('hex').toLowerCase()
          const outCodeHash = TokenProto.getScriptCodeHash(scriptBuf).toString('hex').toLowerCase()
          const outAddr = TokenProto.getTokenAddress(scriptBuf).toString('hex').toLowerCase()
          const tokAmt = TokenProto.getTokenAmount(scriptBuf)
          if (outTokenID.length === 40 && outCodeHash.length === 40 && outAddr.length === 40 && tokAmt > BigInt(0)) {
            const mapKey = `${outAddr}:${outCodeHash}:${outTokenID}`
            const list = this.recentTokenOutputs.get(mapKey) || []
            const outKey = `${normTxid}:${vout}`
            if (!list.some((u) => `${u.txid.toLowerCase()}:${u.vout}` === outKey || `${legacyTxid}:${vout}` === `${u.txid.toLowerCase()}:${u.vout}`)) {
              list.push({
                txid: normTxid,
                vout,
                satoshis: Number(output.satoshis),
                scriptHex: scriptBuf.toString('hex'),
                tokenAmount: tokAmt,
                tokenID: outTokenID,
                tokenCodeHash: outCodeHash,
                expiresAt,
              })
              this.recentTokenOutputs.set(mapKey, list)
            }
          }
        } catch (_) {
          // non-token contract output
        }
      }
    }
    this.pruneZeroConfOverlay()
  }

  cacheRawTx(txid: string, rawHex: string): void {
    this.txCache.set(txid.toLowerCase(), rawHex)
  }

  private isPermanentBroadcastRejection(msg: string): boolean {
    const lower = msg.toLowerCase()
    return (
      lower.includes('txn-mempool-conflict') ||
      lower.includes('insufficient priority') ||
      lower.includes('bad-txns-inputs-missingorspent') ||
      lower.includes('missing inputs') ||
      lower.includes('mandatory-script-verify-flag-failed') ||
      lower.includes('script-verify') ||
      lower.includes('min relay fee') ||
      lower.includes('dust') ||
      lower.includes('non-final') ||
      lower.includes('oversized')
    )
  }

  private async retry<T>(label: string, fn: () => Promise<T>, maxRetries = 4, delayMs = 600): Promise<T> {
    let lastErr: any
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        return await fn()
      } catch (e: any) {
        lastErr = e
        const detail = e?.response?.data?.message || e?.message || String(e)
        if (e?.nonRetryable || this.isPermanentBroadcastRejection(detail)) {
          break
        }
        if (attempt < maxRetries) {
          await new Promise((r) => setTimeout(r, delayMs * attempt))
        }
      }
    }
    const detail = lastErr?.response?.data?.message || lastErr?.message || String(lastErr)
    const wrapped: any = new Error(`[ChainProvider] ${label} failed: ${detail}`)
    if (lastErr?.nonRetryable || this.isPermanentBroadcastRejection(detail)) {
      wrapped.nonRetryable = true
    }
    throw wrapped
  }

  async getRawTx(txid: string): Promise<string> {
    const key = txid.toLowerCase()
    const hit = this.txCache.get(key)
    if (hit) return hit

    if (this.higunUrl) {
      try {
        const resp = await axios.get(`${this.higunUrl}/mvc/tx/${txid}/raw`, { timeout: 15000 })
        const hex =
          resp.data?.txHex ||
          resp.data?.hex ||
          resp.data?.rawTx ||
          (typeof resp.data === 'string' && /^[0-9a-fA-F]+$/.test(resp.data.trim()) ? resp.data.trim() : '')
        if (hex && typeof hex === 'string') {
          this.txCache.set(key, hex)
          return hex
        }
      } catch (_) {
        // fall back to Metalet v4
      }
    }

    const hex = await this.retry(`getRawTx(${txid})`, async () => {
      const resp = await axios.get(`${this.metaletMvcBase}/tx/raw`, {
        params: { net: this.net, txId: txid },
        timeout: 20000,
      })
      const raw = resp.data?.data?.hex || (typeof resp.data?.data === 'string' ? resp.data.data : '')
      if (!raw || typeof raw !== 'string' || (resp.data?.code !== undefined && resp.data.code !== 0)) {
        throw new Error(`Unable to fetch raw tx ${txid}: ${JSON.stringify(resp.data)}`)
      }
      return raw
    })
    this.txCache.set(key, hex)
    return hex
  }

  async broadcastTx(txHex: string): Promise<string> {
    const parsed = new mvc.Transaction(txHex)
    const expectedTxid = canonicalV10TxId(parsed)

    const txid = await this.retry(`broadcastTx(${expectedTxid})`, async () => {
      if (this.higunUrl) {
        try {
          const resp = await axios.post(
            `${this.higunUrl}/mvc/broadcast`,
            { hex: txHex },
            { timeout: 25000 }
          )
          const id =
            resp.data?.txid ||
            resp.data?.txId ||
            resp.data?.TxId ||
            (typeof resp.data?.data === 'string' ? resp.data.data : '')
          if (id && typeof id === 'string') {
            return id
          }
          const bodyStr = JSON.stringify(resp.data || {})
          if (
            bodyStr.includes('already in block chain') ||
            bodyStr.includes('txn-already-known') ||
            bodyStr.includes('txn-already-in-mempool')
          ) {
            return expectedTxid
          }
        } catch (err: any) {
          const errStr = JSON.stringify(err?.response?.data || err?.message || '')
          if (
            errStr.includes('already in block chain') ||
            errStr.includes('txn-already-known') ||
            errStr.includes('txn-already-in-mempool')
          ) {
            return expectedTxid
          }
          // fall back to Metalet v4 broadcast
        }
      }

      const resp = await axios.post(
        `${this.metaletMvcBase}/tx/broadcast`,
        { net: this.net, rawTx: txHex },
        { timeout: 25000 }
      )
      if (resp.data && resp.data.code === 0 && resp.data.data) {
        const id =
          resp.data.data.TxId ||
          resp.data.data.txid ||
          resp.data.data.txId ||
          (typeof resp.data.data === 'string' ? resp.data.data : '')
        if (id && typeof id === 'string') {
          return id
        }
      }
      const msg = JSON.stringify(resp.data)
      if (
        msg.includes('already in block chain') ||
        msg.includes('txn-already-known') ||
        msg.includes('txn-already-in-mempool')
      ) {
        return expectedTxid
      }
      throw new Error(`Metalet broadcast rejected: ${msg}`)
    })

    this.txCache.set(txid.toLowerCase(), txHex)
    this.txCache.set(expectedTxid.toLowerCase(), txHex)
    try {
      this.recordBroadcastedTx(parsed, txid)
    } catch (_) {
      // non-fatal overlay tracking error
    }
    return txid
  }

  private applyMvcOverlay(address: string, fetched: MvcUtxo[]): MvcUtxo[] {
    this.pruneZeroConfOverlay()
    const addrHashHex = new mvc.Address(address, this.net).hashBuffer.toString('hex').toLowerCase()
    const out: MvcUtxo[] = []
    const seen = new Set<string>()
    for (const u of fetched) {
      const k = `${u.txid.toLowerCase()}:${u.vout}`
      if (this.recentSpent.has(k) || seen.has(k)) continue
      seen.add(k)
      out.push(u)
    }
    const local = this.recentMvcOutputs.get(addrHashHex) || []
    for (const u of local) {
      const k = `${u.txid.toLowerCase()}:${u.vout}`
      if (this.recentSpent.has(k) || seen.has(k)) continue
      seen.add(k)
      out.push({ txid: u.txid, vout: u.vout, satoshis: u.satoshis, scriptHex: u.scriptHex })
    }
    return out
  }

  async getMvcUtxos(address: string): Promise<MvcUtxo[]> {
    const p2pkhHex = mvc.Script.buildPublicKeyHashOut(new mvc.Address(address, this.net)).toHex()

    try {
      const all: MvcUtxo[] = []
      const seen = new Set<string>()
      let flag = ''
      for (let page = 0; page < 20; page++) {
        const list = await this.retry(`getMvcUtxos(${address},flag=${flag})`, async () => {
          const params: Record<string, any> = { net: this.net, address }
          if (flag) params.flag = flag
          const resp = await axios.get(`${this.metaletMvcBase}/address/utxo-list`, {
            params,
            timeout: 20000,
          })
          if (!resp.data || resp.data.code !== 0 || !resp.data.data) {
            throw new Error(`Unexpected utxo-list response: ${JSON.stringify(resp.data)}`)
          }
          return Array.isArray(resp.data.data.list) ? resp.data.data.list : []
        })
        if (list.length === 0) break
        for (const u of list) {
          const txid = String(u.txid || u.txId || '')
          const vout = Number(u.outIndex ?? u.vout ?? 0)
          const satoshis = Number(u.value ?? u.satoshis ?? 0)
          if (!txid || satoshis <= 0) continue
          const key = `${txid.toLowerCase()}:${vout}`
          if (seen.has(key)) continue
          seen.add(key)
          all.push({ txid, vout, satoshis, scriptHex: p2pkhHex })
        }
        const nextFlag = String(list[list.length - 1]?.flag || '')
        if (!nextFlag || nextFlag === '0' || nextFlag === flag || list.length < 10) break
        flag = nextFlag
      }
      return this.applyMvcOverlay(address, all)
    } catch (metaletErr) {
      if (!this.higunUrl) throw metaletErr
      const resp = await axios.get(`${this.higunUrl}/utxos`, {
        params: { address },
        timeout: 15000,
      })
      const list = Array.isArray(resp.data?.utxos)
        ? resp.data.utxos
        : Array.isArray(resp.data)
          ? resp.data
          : resp.data?.data || []
      const mapped: MvcUtxo[] = list
        .filter((u: any) => Number(u.amount ?? u.satoshis ?? u.value ?? 0) > 0)
        .map((u: any) => ({
          txid: String(u.tx_id || u.txid || u.txId),
          vout: Number(u.index ?? u.outIndex ?? u.vout ?? u.txIndex ?? 0),
          satoshis: Number(u.amount ?? u.satoshis ?? u.value),
          scriptHex: p2pkhHex,
        }))
      return this.applyMvcOverlay(address, mapped)
    }
  }

  private async getTokenUtxosFromIndexer(
    address: string,
    addrHashHex: string,
    tokenCodeHash: string,
    tokenID: string
  ): Promise<TokenUtxo[]> {
    const wantCodeHash = tokenCodeHash.toLowerCase()
    const wantTokenID = tokenID.toLowerCase()

    type RawFtCandidate = {
      txid: string
      vout: number
      value: bigint
      satoshis: number
    }

    const candidates: RawFtCandidate[] = []
    const seenCand = new Set<string>()
    let flag = ''
    const pageSize = 100

    for (let page = 0; page < 20; page++) {
      const list = await this.retry(`getFtIndexerUtxos(${address},${tokenID},flag=${flag})`, async () => {
        const params: Record<string, any> = {
          address,
          codeHash: tokenCodeHash,
          genesis: tokenID,
          size: pageSize,
        }
        if (flag) params.flag = flag
        const resp = await axios.get(`${this.ftIndexerUrl}/ft/utxos`, {
          params,
          timeout: 15000,
        })
        if (!resp.data || resp.data.code !== 0 || !resp.data.data) {
          throw new Error(`Unexpected ft-utxo-indexer response: ${JSON.stringify(resp.data)}`)
        }
        const rawList = resp.data.data.utxos ?? resp.data.data.list ?? []
        return Array.isArray(rawList) ? rawList : []
      })
      if (list.length === 0) break

      let nextFlag = ''
      for (const item of list) {
        const txid = String(item.txid || item.txId || '').toLowerCase()
        const vout = Number(item.txIndex ?? item.vout ?? item.outIndex ?? -1)
        const valStr = String(item.valueString ?? item.value ?? '0')
        const satoshis = Number(item.satoshi ?? item.satoshiString ?? 0)
        if (item.flag !== undefined && item.flag !== null && String(item.flag) !== '') {
          nextFlag = String(item.flag)
        }
        if (!txid || vout < 0) continue
        let value = BigInt(0)
        try {
          value = BigInt(valStr)
        } catch (_) {
          continue
        }
        if (value <= BigInt(0)) continue
        const key = `${txid}:${vout}`
        if (seenCand.has(key)) continue
        seenCand.add(key)
        candidates.push({ txid, vout, value, satoshis })
      }

      if (list.length < pageSize || !nextFlag || nextFlag === '0' || nextFlag === flag) break
      flag = nextFlag
    }

    this.pruneZeroConfOverlay()
    const overlayKey = `${addrHashHex}:${wantCodeHash}:${wantTokenID}`
    const localToks = this.recentTokenOutputs.get(overlayKey) || []

    // Filter out recently spent outpoints and sort largest-first before fetching raw txs
    const unspentCandidates = candidates
      .filter((c) => !this.recentSpent.has(`${c.txid}:${c.vout}`))
      .sort((a, b) => (b.value > a.value ? 1 : b.value < a.value ? -1 : 0))

    // Cap raw tx fetches to the top 30 largest UTXOs (FT contract uses <=3 inputs per tx)
    const topCandidates = unspentCandidates.slice(0, 30)
    const uniqueTxids = Array.from(new Set(topCandidates.map((c) => c.txid)))
    const rawHexList = await runWithConcurrency(uniqueTxids, 6, (id) => this.getRawTx(id))
    const txById = new Map<string, any>()
    for (let i = 0; i < uniqueTxids.length; i++) {
      txById.set(uniqueTxids[i], new mvc.Transaction(rawHexList[i]))
    }

    const out: TokenUtxo[] = []
    const seenOut = new Set<string>()
    for (const c of topCandidates) {
      const tx = txById.get(c.txid)
      if (!tx || c.vout < 0 || c.vout >= (tx.outputs || []).length) continue
      const output = tx.outputs[c.vout]
      const scriptBuf: Buffer = output.script.toBuffer()
      if (scriptBuf.length < TokenProto.DATA_LEN + 20) continue
      try {
        const outTokenID = TokenProto.getTokenID(scriptBuf).toString('hex').toLowerCase()
        const outCodeHash = TokenProto.getScriptCodeHash(scriptBuf).toString('hex').toLowerCase()
        const outAddr = TokenProto.getTokenAddress(scriptBuf).toString('hex').toLowerCase()
        const tokAmt = TokenProto.getTokenAmount(scriptBuf)
        if (
          outTokenID !== wantTokenID ||
          outCodeHash !== wantCodeHash ||
          outAddr !== addrHashHex ||
          tokAmt <= BigInt(0)
        ) {
          continue
        }
        const canonId = canonicalV10TxId(tx).toLowerCase()
        const outKey = `${canonId}:${c.vout}`
        if (this.recentSpent.has(outKey) || seenOut.has(outKey)) continue
        seenOut.add(outKey)
        out.push({
          txid: canonId,
          vout: c.vout,
          satoshis: Number(output.satoshis),
          scriptHex: scriptBuf.toString('hex'),
          tokenAmount: tokAmt,
          tokenID: outTokenID,
          tokenCodeHash: outCodeHash,
        })
      } catch (_) {
        // non-token output
      }
    }

    for (const u of localToks) {
      const outKey = `${u.txid.toLowerCase()}:${u.vout}`
      if (this.recentSpent.has(outKey) || seenOut.has(outKey)) continue
      seenOut.add(outKey)
      const { expiresAt: _e, ...rest } = u
      out.push(rest)
    }

    out.sort((a, b) => (a.tokenAmount > b.tokenAmount ? -1 : a.tokenAmount < b.tokenAmount ? 1 : 0))
    return out
  }

  private async getTokenUtxosFromMetaletTxList(
    address: string,
    addrHashHex: string,
    tokenCodeHash: string,
    tokenID: string,
    maxPages = 50
  ): Promise<{ utxos: TokenUtxo[]; spent: Set<string> }> {
    const wantCodeHash = tokenCodeHash.toLowerCase()
    const wantTokenID = tokenID.toLowerCase()

    const txIds: string[] = []
    const txIdSet = new Set<string>()
    let flag = ''
    for (let page = 0; page < maxPages; page++) {
      const list = await this.retry(`getFtTxList(${address},${tokenID},flag=${flag})`, async () => {
        const params: Record<string, any> = {
          net: this.net,
          address,
          codeHash: tokenCodeHash,
          genesis: tokenID,
          size: 20,
        }
        if (flag) params.flag = flag
        const resp = await axios.get(`${this.metaletMvcBase}/address/contract/ft/tx-list`, {
          params,
          timeout: maxPages === 1 ? 8000 : 20000,
        })
        if (!resp.data || resp.data.code !== 0 || !resp.data.data) {
          throw new Error(`Unexpected ft tx-list response: ${JSON.stringify(resp.data)}`)
        }
        return Array.isArray(resp.data.data.list) ? resp.data.data.list : []
      }, maxPages === 1 ? 2 : 4)
      if (list.length === 0) break
      for (const item of list) {
        const id = String(item.txid || item.txId || '')
        if (id && !txIdSet.has(id.toLowerCase())) {
          txIdSet.add(id.toLowerCase())
          txIds.push(id)
        }
      }
      const nextFlag = String(list[list.length - 1]?.flag || '')
      if (!nextFlag || nextFlag === '0' || nextFlag === flag) break
      flag = nextFlag
    }

    const spent = new Set<string>(this.recentSpent.keys())
    if (txIds.length === 0) {
      return { utxos: [], spent }
    }

    const rawHexes = await runWithConcurrency(txIds, 6, (id) => this.getRawTx(id))
    const parsedTxs = rawHexes.map((hex, idx) => {
      const tx = new mvc.Transaction(hex)
      const canonId = canonicalV10TxId(tx).toLowerCase()
      const legacyId = String(tx.id || '').toLowerCase()
      const apiId = txIds[idx].toLowerCase()
      return { tx, canonId, legacyId, apiId }
    })

    for (const { tx } of parsedTxs) {
      for (const inp of tx.inputs) {
        spent.add(`${inp.prevTxId.toString('hex').toLowerCase()}:${inp.outputIndex}`)
      }
    }

    const out: TokenUtxo[] = []
    const seenOut = new Set<string>()
    for (const { tx, canonId, legacyId, apiId } of parsedTxs) {
      for (let vout = 0; vout < tx.outputs.length; vout++) {
        const output = tx.outputs[vout]
        const scriptBuf: Buffer = output.script.toBuffer()
        if (scriptBuf.length < TokenProto.DATA_LEN + 20) continue
        try {
          const outTokenID = TokenProto.getTokenID(scriptBuf).toString('hex').toLowerCase()
          const outCodeHash = TokenProto.getScriptCodeHash(scriptBuf).toString('hex').toLowerCase()
          const outAddr = TokenProto.getTokenAddress(scriptBuf).toString('hex').toLowerCase()
          if (outTokenID !== wantTokenID || outCodeHash !== wantCodeHash || outAddr !== addrHashHex) {
            continue
          }
          if (
            spent.has(`${canonId}:${vout}`) ||
            spent.has(`${legacyId}:${vout}`) ||
            spent.has(`${apiId}:${vout}`)
          ) {
            continue
          }
          const outKey = `${canonId}:${vout}`
          if (seenOut.has(outKey)) continue
          seenOut.add(outKey)
          out.push({
            txid: canonId,
            vout,
            satoshis: output.satoshis,
            scriptHex: scriptBuf.toString('hex'),
            tokenAmount: TokenProto.getTokenAmount(scriptBuf),
            tokenID: outTokenID,
            tokenCodeHash: outCodeHash,
          })
        } catch (_) {
          // non-token output
        }
      }
    }

    return { utxos: out, spent }
  }

  async getTokenUtxos(address: string, tokenCodeHash: string, tokenID: string): Promise<TokenUtxo[]> {
    const addrHashHex = new mvc.Address(address, this.net).hashBuffer.toString('hex').toLowerCase()
    const wantCodeHash = tokenCodeHash.toLowerCase()
    const wantTokenID = tokenID.toLowerCase()

    // Primary: authoritative FT UTXO indexer (/ft/utxos) — returns full historical confirmed FT UTXOs
    // regardless of age. Merged with Metalet page-0 recent ft/tx-list so brand-new 0-conf mempool FT
    // outputs (including contract-hash order lock txs not yet indexed by ft-utxo-indexer) and external
    // mempool spends are reflected immediately.
    if (this.ftIndexerUrl) {
      try {
        const indexerUtxos = await this.getTokenUtxosFromIndexer(address, addrHashHex, tokenCodeHash, tokenID)
        let recentMetaletUtxos: TokenUtxo[] = []
        let recentMetaletSpent = new Set<string>()
        try {
          const recent = await this.getTokenUtxosFromMetaletTxList(address, addrHashHex, tokenCodeHash, tokenID, 1)
          recentMetaletUtxos = recent.utxos
          recentMetaletSpent = recent.spent
        } catch (_) {
          // Non-fatal: indexer results + local 0-conf overlay remain authoritative
        }

        const merged: TokenUtxo[] = []
        const seen = new Set<string>()
        for (const u of [...indexerUtxos, ...recentMetaletUtxos]) {
          const key = `${u.txid.toLowerCase()}:${u.vout}`
          if (this.recentSpent.has(key) || recentMetaletSpent.has(key) || seen.has(key)) continue
          seen.add(key)
          merged.push(u)
        }
        merged.sort((a, b) => (a.tokenAmount > b.tokenAmount ? -1 : a.tokenAmount < b.tokenAmount ? 1 : 0))
        return merged
      } catch (indexerErr: any) {
        console.warn(
          `[ChainProvider] ft-utxo-indexer failed for ${address}/${tokenID}, falling back to Metalet ft/tx-list: ${
            indexerErr?.message || indexerErr
          }`
        )
      }
    }

    // Fallback: paginate Metalet v4 ft/tx-list until flag === '0'
    this.pruneZeroConfOverlay()
    const overlayKey = `${addrHashHex}:${wantCodeHash}:${wantTokenID}`
    const localToks = this.recentTokenOutputs.get(overlayKey) || []
    const { utxos: out, spent } = await this.getTokenUtxosFromMetaletTxList(
      address,
      addrHashHex,
      tokenCodeHash,
      tokenID,
      50
    )

    const seenOut = new Set<string>(out.map((u) => `${u.txid.toLowerCase()}:${u.vout}`))
    for (const u of localToks) {
      const outKey = `${u.txid.toLowerCase()}:${u.vout}`
      if (spent.has(outKey) || seenOut.has(outKey)) continue
      seenOut.add(outKey)
      const { expiresAt: _e, ...rest } = u
      out.push(rest)
    }

    // Largest-first minimizes multi-UTXO merges when placing asks / token orders
    out.sort((a, b) => (a.tokenAmount > b.tokenAmount ? -1 : a.tokenAmount < b.tokenAmount ? 1 : 0))
    return out
  }

  isOutpointRecentlySpent(txid: string, vout: number): boolean {
    this.pruneZeroConfOverlay()
    return this.recentSpent.has(`${txid.toLowerCase()}:${vout}`)
  }

  async getRecentAddressTxs(address: string, limit = 80): Promise<AddressTxSummary[]> {
    const maxPages = Math.min(10, Math.max(1, Math.ceil(limit / 10)))
    const seen = new Map<string, AddressTxSummary>()
    let flag = ''
    for (let page = 0; page < maxPages && seen.size < limit; page++) {
      const params: Record<string, any> = { address, net: this.net, size: 20 }
      if (flag) params.flag = flag
      const resp = await axios.get(`${this.metaletMvcBase}/address/tx-list`, {
        params,
        timeout: 10000,
      })
      const list = resp.data?.data?.list || []
      if (!Array.isArray(list) || list.length === 0) break
      let nextFlag = ''
      for (const item of list) {
        const id = String(item?.txid || '').toLowerCase()
        if (id && !seen.has(id)) {
          seen.set(id, {
            txid: id,
            time: Number(item?.time || 0),
            height: Number(item?.height ?? -1),
          })
        }
        if (item?.flag !== undefined && item?.flag !== null && String(item.flag) !== '') {
          nextFlag = String(item.flag)
        }
      }
      if (!nextFlag || nextFlag === flag) break
      flag = nextFlag
    }
    return Array.from(seen.values())
  }
}

/**
 * In-memory ChainProvider used for deterministic unit/integration tests and local verification.
 */
export class InMemoryChainProvider implements ChainProvider {
  readonly rawTxs = new Map<string, string>()
  readonly broadcasted: Array<{ txid: string; txHex: string }> = []
  private readonly mvcUtxos = new Map<string, MvcUtxo[]>()
  private readonly tokenUtxos = new Map<string, TokenUtxo[]>()
  private readonly spentOutpoints = new Set<string>()

  registerTx(tx: any): string {
    const txid = canonicalV10TxId(tx)
    const hex = tx.uncheckedSerialize()
    this.rawTxs.set(txid.toLowerCase(), hex)
    this.rawTxs.set(tx.id.toLowerCase(), hex)
    return txid
  }

  setMvcUtxos(address: string, utxos: MvcUtxo[]): void {
    this.mvcUtxos.set(address, utxos)
  }

  setTokenUtxos(address: string, utxos: TokenUtxo[]): void {
    this.tokenUtxos.set(address, utxos)
  }

  async getRawTx(txid: string): Promise<string> {
    const raw = this.rawTxs.get(txid.toLowerCase())
    if (!raw) throw new Error(`InMemoryChainProvider: unknown txid ${txid}`)
    return raw
  }

  async broadcastTx(txHex: string): Promise<string> {
    const tx = new mvc.Transaction(txHex)
    const txid = canonicalV10TxId(tx)
    this.rawTxs.set(txid.toLowerCase(), txHex)
    this.rawTxs.set(tx.id.toLowerCase(), txHex)
    for (const inp of tx.inputs || []) {
      const pid = Buffer.isBuffer(inp.prevTxId)
        ? inp.prevTxId.toString('hex').toLowerCase()
        : String(inp.prevTxId || '').toLowerCase()
      if (pid) this.spentOutpoints.add(`${pid}:${inp.outputIndex}`)
    }
    this.broadcasted.push({ txid, txHex })
    return txid
  }

  isOutpointRecentlySpent(txid: string, vout: number): boolean {
    return this.spentOutpoints.has(`${txid.toLowerCase()}:${vout}`)
  }

  async getRecentAddressTxs(_address: string, limit = 80): Promise<AddressTxSummary[]> {
    const seen = new Set<string>()
    const out: AddressTxSummary[] = []
    for (let i = this.broadcasted.length - 1; i >= 0 && out.length < limit; i--) {
      const id = this.broadcasted[i].txid.toLowerCase()
      if (seen.has(id)) continue
      seen.add(id)
      out.push({ txid: id, time: Math.floor(Date.now() / 1000), height: -1 })
    }
    return out
  }

  async getMvcUtxos(address: string): Promise<MvcUtxo[]> {
    return this.mvcUtxos.get(address) || []
  }

  async getTokenUtxos(address: string, tokenCodeHash: string, tokenID: string): Promise<TokenUtxo[]> {
    return (this.tokenUtxos.get(address) || []).filter(
      (u) =>
        u.tokenCodeHash.toLowerCase() === tokenCodeHash.toLowerCase() &&
        u.tokenID.toLowerCase() === tokenID.toLowerCase()
    )
  }
}
