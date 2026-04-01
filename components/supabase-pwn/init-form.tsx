"use client"

import { useEffect, useState } from "react"
import { ChevronDown, ChevronRight, Loader2, Globe, AlertCircle, X } from "lucide-react"
import { useSupabase } from "@/lib/supabase-context"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Badge } from "@/components/ui/badge"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible"

async function proxyFetch(url: string): Promise<string | null> {
  // Use our own Next.js API route — no CORS, no size limits
  try {
    const res = await fetch(`/api/proxy?url=${encodeURIComponent(url)}`)
    if (res.ok) {
      const text = await res.text()
      if (text.length > 0) return text
    }
  } catch {
    // fall through
  }
  return null
}

/** Parse sw.js precacheAndRoute([...]) to get asset URLs — same approach as chupabase */
function parsePrecacheUrls(swContent: string): string[] {
  const m = swContent.match(/precacheAndRoute\(\s*(\[[\s\S]*?\])\s*[,)]/)
  if (!m) return []
  try {
    // JS object keys aren't quoted — fix that before JSON.parse
    const fixed = m[1]
      .replace(/([{,])\s*(\w+)\s*:/g, '$1"$2":')
      .replace(/,\s*([}\]])/g, '$1')
    const entries: { url?: string }[] = JSON.parse(fixed)
    return entries.map((e) => e.url ?? "").filter(Boolean)
  } catch {
    return []
  }
}

/** Extract JS src URLs from HTML — fallback when sw.js is unavailable */
function parseHtmlJsUrls(html: string, origin: string): string[] {
  const seen = new Set<string>()
  const results: string[] = []

  const push = (raw: string) => {
    if (!raw || raw.startsWith("data:")) return
    let full: string
    if (raw.startsWith("http://") || raw.startsWith("https://")) {
      full = raw
    } else if (raw.startsWith("//")) {
      full = "https:" + raw
    } else {
      full = origin + (raw.startsWith("/") ? raw : "/" + raw)
    }
    if (!seen.has(full)) { seen.add(full); results.push(full) }
  }

  // src= and href= with .js — any quote style, any path
  for (const m of html.matchAll(/(?:src|href)=["']([^"']*\.js(?:\?[^"']*)?)["']/gi)) push(m[1])
  // Unquoted or backtick variants
  for (const m of html.matchAll(/(?:src|href)=`([^`]*\.js(?:\?[^`]*)?)`/gi)) push(m[1])
  // Next.js static chunk paths that appear inline (not in src=)
  for (const m of html.matchAll(/["'`](\/(?:_next|assets|static)\/[^"'`\s]*\.js(?:\?[^"'`\s]*)?)["'`]/g)) push(m[1])

  return results
}

const JWT_RE = /eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}/

/** Core credential extraction from bundle content — mirrors chupabase's discover_supabase_config */
function extractCredentials(content: string): { url: string | null; key: string | null } {
  // Always prefer explicit supabase.co URL first
  const supabaseCoMatch = content.match(/["'`](https?:\/\/[a-z0-9-]+\.supabase\.co)["'`]/i)
  const supabaseUrl = supabaseCoMatch
    ? supabaseCoMatch[1].replace(/\/$/, "")
    : null

  // Primary: JWT appearing right after ANY URL (chupabase exact pattern)
  const afterUrlMatch = content.match(
    new RegExp(`https?://[^"'\`\\s]+["'\`][,\\s]*["'\`](${JWT_RE.source})`)
  )
  if (afterUrlMatch) return { url: supabaseUrl, key: afterUrlMatch[1] }

  // Secondary: named variable patterns (env vars, JS vars)
  const namedMatch = content.match(
    new RegExp(`(?:SUPABASE_ANON_KEY|NEXT_PUBLIC_SUPABASE_ANON_KEY|VITE_SUPABASE_ANON_KEY|supabaseAnonKey|anon_key|anonKey|ANON_KEY)["'\`]?\\s*[:=,]\\s*["'\`]?(${JWT_RE.source})`)
  )
  if (namedMatch) return { url: supabaseUrl, key: namedMatch[1] }

  // Tertiary: publishable key format
  const pubMatch = content.match(/(sb_publishable_[A-Za-z0-9_-]{20,})/)
  if (pubMatch) return { url: supabaseUrl, key: pubMatch[1] }

  // Fallback: if we have the Supabase URL, look for any JWT within 1000 chars of it
  if (supabaseUrl) {
    const idx = content.indexOf(supabaseUrl)
    const nearby = content.slice(Math.max(0, idx - 800), idx + 800)
    const nearbyJwt = nearby.match(JWT_RE)
    if (nearbyJwt) return { url: supabaseUrl, key: nearbyJwt[0] }
  }

  // Last resort: any JWT in content (may be unrelated)
  const anyJwt = content.match(JWT_RE)
  return { url: supabaseUrl, key: anyJwt ? anyJwt[0] : null }
}

export type ExtractResult = {
  url: string
  key: string
  tables: string[]
  rpcs: string[]
  edgeFunctions: string[]
}

async function extractFromWebsite(
  targetUrl: string,
  onStatus: (msg: string) => void,
): Promise<ExtractResult> {
  const base = new URL(targetUrl).origin

  // Step 1: try sw.js for the asset list (chupabase approach)
  let jsUrls: string[] = []
  onStatus("Checking service worker (sw.js)...")
  const swContent = await proxyFetch(base + "/sw.js")
  if (swContent) {
    const precache = parsePrecacheUrls(swContent)
    jsUrls = precache
      .filter((u) => u.endsWith(".js") || u.includes(".js?"))
      .map((u) => (u.startsWith("http") ? u : base + "/" + u.replace(/^\//, "")))
    if (jsUrls.length) onStatus(`Found ${jsUrls.length} assets via sw.js`)
  }

  // Step 2: fall back to index.html src= tags
  if (jsUrls.length === 0) {
    onStatus("Fetching index.html...")
    const html = await proxyFetch(targetUrl)
    if (!html) throw new Error("All CORS proxies failed. Try again or check the URL.")
    // Also check inline HTML first
    const fromHtml = extractCredentials(html)
    if (fromHtml.url && fromHtml.key) {
      return { url: fromHtml.url, key: fromHtml.key, tables: [], rpcs: [], edgeFunctions: [] }
    }
    jsUrls = parseHtmlJsUrls(html, base)
    if (jsUrls.length) {
      onStatus(`Found ${jsUrls.length} JS files: ${jsUrls.map(u => u.split("/").pop()).join(", ")}`)
    } else {
      onStatus("No JS files found in HTML, trying common paths...")
    }
  }

  // Step 2b: brute-force common bundle index paths
  if (jsUrls.length === 0) {
    onStatus("Trying common bundle paths...")
    const commonPaths = [
      "/index.js", "/main.js", "/app.js", "/bundle.js",
      "/static/js/main.js", "/static/js/bundle.js", "/static/js/index.js",
      "/assets/index.js",
    ]
    const results = await Promise.all(commonPaths.map(async (p) => {
      const c = await proxyFetch(base + p)
      return c ? { url: base + p, content: c } : null
    }))
    const found = results.filter((r): r is { url: string; content: string } => r !== null)
    if (found.length) {
      found.sort((a, b) => b.content.length - a.content.length)
      for (const { content } of found) {
        const creds = extractCredentials(content)
        if (creds.url && creds.key) {
          return { url: creds.url, key: creds.key, tables: [], rpcs: [], edgeFunctions: [] }
        }
      }
    }
    throw new Error("No JS assets found. The site may use SSR or a CDN.")
  }

  // Step 3: fetch JS files in parallel, sort by size, search largest first
  onStatus(`Fetching ${Math.min(jsUrls.length, 20)} JS files...`)
  const candidates = jsUrls.slice(0, 20)
  const fetched: Array<{ url: string; content: string }> = []

  await Promise.all(
    candidates.map(async (u) => {
      const c = await proxyFetch(u)
      if (c) fetched.push({ url: u, content: c })
    })
  )

  onStatus(`Scanning ${fetched.length} files for Supabase credentials...`)

  // Sort by size descending — main bundle is usually the largest
  fetched.sort((a, b) => b.content.length - a.content.length)

  for (const { content } of fetched) {
    const creds = extractCredentials(content)
    if (creds.url && creds.key) {
      const tables = [...content.matchAll(/\.from\(["'`]([\w ]+)["'`]\)/g)].map((m) => m[1])
      const rpcs = [...content.matchAll(/\.rpc\(["'`]([\w ]+)["'`]\)/g)].map((m) => m[1])
      const edgeFunctions = [...content.matchAll(/supabase\.co\/functions\/v1\/([^"'`\s/]+)/g)].map((m) => m[1])
      return {
        url: creds.url,
        key: creds.key,
        tables: [...new Set(tables)].sort(),
        rpcs: [...new Set(rpcs)].sort(),
        edgeFunctions: [...new Set(edgeFunctions)].sort(),
      }
    }
  }

  for (const { content } of fetched) {
    const { url } = extractCredentials(content)
    if (url) throw new Error("Found Supabase URL but could not extract the API key.")
  }

  throw new Error(`No Supabase credentials found. Scanned ${fetched.length} JS files.`)
}

const STORAGE_KEY = "supabase-pwn-config"

function saveConfig(projectUrl: string, apiKey: string) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ projectUrl, apiKey }))
  } catch { /* ignore */ }
}

function clearConfig() {
  try {
    localStorage.removeItem(STORAGE_KEY)
  } catch { /* ignore */ }
}

const KEY_TYPE_LABELS: Record<string, { label: string; color: string }> = {
  publishable: { label: "Publishable", color: "bg-sky-600" },
  secret: { label: "Secret", color: "bg-red-500" },
  anon: { label: "Anon (JWT)", color: "bg-slate-600" },
  service_role: { label: "Service Role (JWT)", color: "bg-amber-600" },
  unknown: { label: "Unknown", color: "bg-slate-500" },
}

export function InitForm() {
  const { initialized, projectUrl: connectedUrl, keyType, initialize, disconnect } =
    useSupabase()

  const [isOpen, setIsOpen] = useState(true)
  const [targetUrl, setTargetUrl] = useState("")
  const [extracting, setExtracting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [status, setStatus] = useState<string | null>(null)

  // Auto-collapse when connected, expand when disconnected
  useEffect(() => {
    setIsOpen(!initialized)
  }, [initialized])

  async function handleExtract() {
    const t = targetUrl.trim()
    if (!t || extracting) return
    setExtracting(true)
    setError(null)
    setStatus("Starting extraction...")
    try {
      const result = await extractFromWebsite(t, (msg) => setStatus(msg))
      const extras = [
        result.tables.length ? `${result.tables.length} tables` : "",
        result.rpcs.length ? `${result.rpcs.length} RPCs` : "",
        result.edgeFunctions.length ? `${result.edgeFunctions.length} edge functions` : "",
      ].filter(Boolean).join(", ")
      setStatus(`Connecting${extras ? ` · ${extras}` : ""}...`)
      await initialize(result.url, result.key)
      saveConfig(result.url, result.key)
      setStatus(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Extraction failed")
      setStatus(null)
    } finally {
      setExtracting(false)
    }
  }

  function handleDisconnect() {
    disconnect()
    clearConfig()
    setTargetUrl("")
    setError(null)
    setStatus(null)
  }

  return (
    <Collapsible open={isOpen} onOpenChange={setIsOpen}>
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <CollapsibleTrigger asChild>
                <Button variant="ghost" size="icon-xs">
                  {isOpen ? (
                    <ChevronDown className="h-4 w-4" />
                  ) : (
                    <ChevronRight className="h-4 w-4" />
                  )}
                </Button>
              </CollapsibleTrigger>
              <CardTitle className="text-sm">Supabase Connection</CardTitle>
              {initialized && (
                <>
                  <Badge className="bg-primary text-primary-foreground hover:bg-primary">
                    Connected
                  </Badge>
                  <Badge className={`${KEY_TYPE_LABELS[keyType].color} text-white hover:${KEY_TYPE_LABELS[keyType].color}`}>
                    {KEY_TYPE_LABELS[keyType].label}
                  </Badge>
                </>
              )}
            </div>
            {initialized && (
              <Button
                variant="outline"
                size="sm"
                onClick={handleDisconnect}
              >
                Disconnect
              </Button>
            )}
          </div>
          {initialized && !isOpen && (
            <p className="text-xs text-muted-foreground truncate pl-8">
              {connectedUrl}
            </p>
          )}
        </CardHeader>

        <CollapsibleContent>
          <CardContent className="space-y-3">
            <div className="flex gap-2">
              <div className="relative flex-1">
                <Globe className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground pointer-events-none" />
                <Input
                  id="target-url"
                  type="url"
                  placeholder="https://example.com"
                  value={targetUrl}
                  onChange={(e) => { setTargetUrl(e.target.value); setError(null) }}
                  onKeyDown={(e) => e.key === "Enter" && handleExtract()}
                  disabled={extracting || initialized}
                  className="pl-8"
                />
              </div>
              <Button
                onClick={handleExtract}
                disabled={!targetUrl.trim() || extracting || initialized}
                className="shrink-0"
              >
                {extracting ? <Loader2 className="h-4 w-4 animate-spin" /> : "Pwn"}
              </Button>
            </div>

            {status && (
              <div className="flex items-center gap-2 text-xs text-muted-foreground px-1">
                <Loader2 className="h-3 w-3 animate-spin shrink-0" />
                <span>{status}</span>
              </div>
            )}

            {error && (
              <div className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2.5 text-xs text-destructive">
                <AlertCircle className="h-3.5 w-3.5 mt-0.5 shrink-0" />
                <span className="flex-1">{error}</span>
                <button onClick={() => setError(null)} className="shrink-0 opacity-60 hover:opacity-100">
                  <X className="h-3 w-3" />
                </button>
              </div>
            )}
          </CardContent>
        </CollapsibleContent>
      </Card>
    </Collapsible>
  )
}
