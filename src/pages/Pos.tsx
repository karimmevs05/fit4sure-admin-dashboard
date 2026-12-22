import { useState, useEffect, useCallback, useRef } from 'react'
import axios from 'axios'
import { loadStripeTerminal, type Terminal, type Reader } from '@stripe/terminal-js'

// Real counter POS: pulls the live Counter Products catalog, builds a cart,
// and charges a real Stripe Terminal reader. No fake success animation --
// if no reader is paired yet (expected until the S700 is registered via
// adminTerminal.js's /locations + /readers setup routes), this surfaces
// that honestly instead of pretending the sale went through.

type CatalogItem = {
  id: number
  name: string
  recipeName: string | null
  recipeId: number | null
  section: 'hot_case' | 'grab_go_hot' | 'grab_go_cold'
  productType: string | null
  daypart: 'breakfast' | 'lunch' | 'all'
  pricingMode: 'flat' | 'format' | 'variant'
  flatPrice: number | null
  formatPrices: Record<string, number> | null
  variantPrices: { label: string; price: number }[] | null
  includedChoice: { groupName: string; options: string[] } | null
  // null = untracked, sells without limit. See
  // migrations/create_counter_product_stock.sql.
  stockOnHand: number | null
  // Build-your-own counter plates: 'protein' | 'side' | null (unrelated
  // item). See migrations/add_plate_role_to_counter_products.sql.
  plateRole: 'protein' | 'side' | null
}

type PlateBuilderMode = 'full' | 'custom' | 'individual'

type StockRow = { id: number; name: string; section: CatalogItem['section']; quantityOnHand: number | null }

type CartLine = {
  id: string // itemId::category, mirrors the mockup's dedup key
  name: string
  category: string
  recipeId: number | null
  counterProductId: number | null
  addonId: number | null
  price: number
  qty: number
}

type Addon = { id: number; name: string; price: number }

const SECTIONS: { key: CatalogItem['section']; label: string }[] = [
  { key: 'hot_case', label: 'Hot Case' },
  { key: 'grab_go_hot', label: 'Grab & Go — Hot' },
  { key: 'grab_go_cold', label: 'Grab & Go — Cold' },
]

function apiUrl() {
  return import.meta.env.VITE_API_BASE_URL
}
function authConfig() {
  return { headers: { Authorization: `Bearer ${localStorage.getItem('token')}` } }
}
function money(n: number) {
  return `$${n.toFixed(2)}`
}

// Florida sales tax (7%, state + local surtax), applied to every item --
// must mirror src/services/posTax.js exactly (round each line, then sum)
// so what's shown here always matches what the backend actually charges
// and records.
const SALES_TAX_RATE = 0.07
function lineSubtotalCents(price: number, qty: number) {
  return Math.round(price * 100) * qty
}
function lineTaxCents(price: number, qty: number) {
  return Math.round(lineSubtotalCents(price, qty) * SALES_TAX_RATE)
}

type ChargeState = 'idle' | 'pairing' | 'collecting' | 'processing' | 'approved' | 'error'
type PaymentMethod = 'card' | 'cash'

// Snapshot of a completed sale, independent of `cart` (which gets cleared a
// few seconds after charge success) -- so "Print receipt" keeps working for
// as long as staff want, not just inside that window.
type ReceiptData = {
  ticketNumber: number
  items: { name: string; qty: number; price: number }[]
  subtotalCents: number
  discountCents: number
  taxCents: number
  tipCents: number
  totalCents: number
  paymentMethod: PaymentMethod
  customerName: string
}

function escapeXml(s: string) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

// Right-pads a label/value pair to a 32-char thermal-paper line (TM-m30III's
// default font at normal width), wrapping the label to its own line first if
// together they'd overflow -- mirrors how a real ESC/POS receipt is laid out.
function receiptLine(label: string, value: string) {
  const width = 32
  if (label.length + value.length + 1 > width) {
    return `${label}\n${' '.repeat(Math.max(0, width - value.length))}${value}`
  }
  return `${label}${' '.repeat(width - label.length - value.length)}${value}`
}

// Builds the ePOS-Print XML SOAP body Epson's TM printers expect at
// /cgi-bin/epos/service.cgi -- see Epson's "ePOS-Print XML User's Manual".
function buildReceiptXml(r: ReceiptData) {
  const lines: string[] = []
  lines.push('<text align="center" width="2" height="2">FIT FOR SURE\n</text>')
  lines.push('<text align="center" width="1" height="1">Counter Receipt\n</text>')
  lines.push(`<text align="left">Order #${r.ticketNumber}\n</text>`)
  lines.push(`<text align="left">${escapeXml(new Date().toLocaleString())}\n</text>`)
  if (r.customerName.trim()) lines.push(`<text align="left">${escapeXml(r.customerName.trim())}\n</text>`)
  lines.push('<text align="left">--------------------------------\n</text>')
  for (const item of r.items) {
    const label = item.qty > 1 ? `${item.qty}x ${item.name}` : item.name
    lines.push(`<text align="left">${escapeXml(receiptLine(label, money(item.price * item.qty)))}\n</text>`)
  }
  lines.push('<text align="left">--------------------------------\n</text>')
  lines.push(`<text align="left">${escapeXml(receiptLine('Subtotal', money(r.subtotalCents / 100)))}\n</text>`)
  if (r.discountCents > 0) {
    lines.push(`<text align="left">${escapeXml(receiptLine('Discount', `-${money(r.discountCents / 100)}`))}\n</text>`)
  }
  lines.push(`<text align="left">${escapeXml(receiptLine('Tax', money(r.taxCents / 100)))}\n</text>`)
  if (r.tipCents > 0) {
    lines.push(`<text align="left">${escapeXml(receiptLine('Tip', money(r.tipCents / 100)))}\n</text>`)
  }
  lines.push(`<text align="left" width="2" height="2">${escapeXml(receiptLine('TOTAL', money((r.totalCents + r.tipCents) / 100)))}\n</text>`)
  lines.push(`<text align="center" width="1" height="1">${r.paymentMethod === 'card' ? 'Paid by card' : 'Paid with cash'}\n</text>`)
  lines.push('<feed line="2"/>')
  lines.push('<text align="center">Thank you!\n</text>')
  lines.push('<feed line="3"/>')
  lines.push('<cut type="feed"/>')

  return (
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>' +
    '<epos-print xmlns="http://www.epson-pos.com/schemas/2011/03/epos-print">' +
    lines.join('') +
    '</epos-print></s:Body></s:Envelope>'
  )
}

export default function PosPage() {
  const [items, setItems] = useState<CatalogItem[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [view, setView] = useState<'catalog' | 'inventory'>('catalog')
  const [activeSection, setActiveSection] = useState<CatalogItem['section']>('hot_case')
  const [activeDaypart, setActiveDaypart] = useState<'breakfast' | 'lunch'>('lunch')
  const [stockRows, setStockRows] = useState<StockRow[]>([])
  const [stockLoading, setStockLoading] = useState(false)
  const [expandedId, setExpandedId] = useState<number | null>(null)
  const [variantModalItem, setVariantModalItem] = useState<CatalogItem | null>(null)
  const [addons, setAddons] = useState<Addon[]>([])
  const [addonModalItem, setAddonModalItem] = useState<CatalogItem | null>(null)
  const [selectedAddonIds, setSelectedAddonIds] = useState<Set<number>>(new Set())
  const [selectedIncludedChoice, setSelectedIncludedChoice] = useState<string | null>(null)
  const [plateBuilderMode, setPlateBuilderMode] = useState<PlateBuilderMode | null>(null)
  // Keyed by counter_product id -> which size variant was picked for it.
  // Full Plate keeps this at size <=1 (radio behavior); Custom Plate lets
  // it grow freely (checkbox behavior) -- "no protein restriction" means
  // Custom Plate doesn't require exactly 1 protein the way Full Plate does.
  const [selectedProteinPicks, setSelectedProteinPicks] = useState<Map<number, { variantLabel: string; price: number }>>(new Map())
  const [selectedSidePicks, setSelectedSidePicks] = useState<Map<number, { variantLabel: string; price: number }>>(new Map())
  const [selectedIndividualPick, setSelectedIndividualPick] = useState<{ id: number; variantLabel: string; price: number } | null>(null)
  const [cart, setCart] = useState<CartLine[]>([])
  // Manager/staff discount toggle -- applied by scaling each real line's
  // price down before tax, not as a synthetic "Discount" line item, since
  // every order line goes through findOrCreateMenu (orderingService.js)
  // and a fake discount line would create a stray "menu" row. This keeps
  // per-item pricing in `orders` reflecting what was actually charged.
  const [discountPct, setDiscountPct] = useState(0)
  const [customerName, setCustomerName] = useState('')
  const [customerPhone, setCustomerPhone] = useState('')
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('card')
  // How much cash the customer physically handed over, for a cash sale --
  // used only to compute change due at the register; the amount actually
  // recorded/charged is still `total` (this never touches the backend).
  const [cashReceived, setCashReceived] = useState('')
  const [chargeState, setChargeState] = useState<ChargeState>('idle')
  const [chargeMessage, setChargeMessage] = useState('')
  const [ticketNumber, setTicketNumber] = useState<number | null>(null)

  // The Epson TM-m30III lives on this iPad's storefront Wi-Fi (not
  // Bluetooth -- Safari can't drive the printer's Bluetooth at all).
  // Persisted per-device since each terminal points at its own printer.
  const [printerIp, setPrinterIp] = useState(() => localStorage.getItem('posPrinterIp') || '')
  const [showPrinterSettings, setShowPrinterSettings] = useState(false)
  const [printerIpDraft, setPrinterIpDraft] = useState(printerIp)
  const [printState, setPrintState] = useState<'idle' | 'printing' | 'done' | 'error'>('idle')
  const [printMessage, setPrintMessage] = useState('')
  const [lastReceipt, setLastReceipt] = useState<ReceiptData | null>(null)

  const terminalRef = useRef<Terminal | null>(null)
  const readerRef = useRef<Reader | null>(null)

  function savePrinterIp() {
    const ip = printerIpDraft.trim()
    setPrinterIp(ip)
    localStorage.setItem('posPrinterIp', ip)
    setShowPrinterSettings(false)
  }

  // POSTs ePOS-Print XML straight to the printer over the local network
  // (Epson's documented path for browser-based printing). Must be HTTPS --
  // this dashboard is served over HTTPS, and Safari blocks a plain-HTTP
  // request from an HTTPS page as mixed content. The printer needs an SSL
  // certificate installed (via its WebConfig page) and this iPad needs to
  // trust it, or the fetch below will fail with a TLS error, not a 400.
  async function printReceipt() {
    if (!lastReceipt) return
    if (!printerIp) {
      setShowPrinterSettings(true)
      return
    }
    setPrintState('printing')
    setPrintMessage('Sending to printer…')
    try {
      const res = await fetch(`https://${printerIp}/cgi-bin/epos/service.cgi?devid=local_printer&timeout=10000`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/xml; charset=utf-8' },
        body: buildReceiptXml(lastReceipt),
      })
      const text = await res.text()
      if (!/success="true"/.test(text)) throw new Error('Printer rejected the job')
      setPrintState('done')
      setPrintMessage('Printed')
      setTimeout(() => setPrintState('idle'), 2500)
    } catch (err) {
      console.error('Error printing receipt:', err)
      setPrintState('error')
      setPrintMessage("Couldn't reach the printer — check its IP, that it's on Wi-Fi, and that this iPad trusts its certificate.")
    }
  }

  const load = useCallback(async () => {
    try {
      const res = await axios.get(`${apiUrl()}/api/admin/counter-products/catalog/live`, authConfig())
      setItems(res.data.data.items)
      setAddons(res.data.data.addons || [])
      setActiveDaypart(res.data.data.currentDaypart)
    } catch (err) {
      console.error('Error loading POS catalog:', err)
      setLoadError('Failed to load the counter catalog')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { load() }, [load])

  const loadStock = useCallback(async () => {
    setStockLoading(true)
    try {
      const res = await axios.get(`${apiUrl()}/api/admin/counter-products/stock`, authConfig())
      setStockRows(res.data.data)
    } catch (err) {
      console.error('Error loading counter stock:', err)
    } finally {
      setStockLoading(false)
    }
  }, [])

  useEffect(() => { if (view === 'inventory') loadStock() }, [view, loadStock])

  async function saveStock(id: number, quantityOnHand: number) {
    const prev = stockRows
    setStockRows(stockRows.map((r) => (r.id === id ? { ...r, quantityOnHand } : r)))
    try {
      await axios.put(`${apiUrl()}/api/admin/counter-products/stock`, { counterProductId: id, quantityOnHand }, authConfig())
      // Keeps the catalog's own sold-out gating in sync without a full page reload.
      setItems(items.map((i) => (i.id === id ? { ...i, stockOnHand: quantityOnHand } : i)))
    } catch (err) {
      console.error('Error saving counter stock:', err)
      setStockRows(prev)
    }
  }

  function addToCart(name: string, category: string, price: number, recipeId: number | null, counterProductId: number | null, addonId: number | null = null) {
    const id = `${name}::${category}`
    setCart((prev) => {
      const existing = prev.find((l) => l.id === id)
      if (existing) return prev.map((l) => (l.id === id ? { ...l, qty: l.qty + 1 } : l))
      return [...prev, { id, name, category, recipeId, counterProductId, addonId, price, qty: 1 }]
    })
  }

  // Adds the base item (its name carrying the required included choice,
  // e.g. "Egg Platter (Bacon)" -- no price change, just what the kitchen
  // should prepare) plus one cart line per selected add-on. Each add-on is
  // its own line (own tax, own real product_addon_id so its revenue is
  // traceable, own line item on the receipt), not folded into the base
  // item's price, matching the printed menu's "+$X" convention.
  function confirmAddonSelection() {
    if (!addonModalItem) return
    if (addonModalItem.includedChoice && !selectedIncludedChoice) return
    const baseName = selectedIncludedChoice ? `${addonModalItem.name} (${selectedIncludedChoice})` : addonModalItem.name
    addToCart(baseName, addonModalItem.productType || 'Hot Case', addonModalItem.flatPrice || 0, addonModalItem.recipeId, addonModalItem.id)
    for (const addon of addons) {
      if (selectedAddonIds.has(addon.id)) {
        addToCart(addon.name, 'Add-on', addon.price, null, null, addon.id)
      }
    }
    setAddonModalItem(null)
    setSelectedAddonIds(new Set())
    setSelectedIncludedChoice(null)
  }

  function toggleAddon(id: number) {
    setSelectedAddonIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id); else next.add(id)
      return next
    })
  }

  // Every protein/side is sellable by size (Regular/Large, 1.8x) via the
  // same counter_product_variants system whole dishes use -- falls back to
  // a single unlabeled "size" for a flat-priced item so the picker code
  // below never needs to branch on pricingMode.
  function itemSizes(item: CatalogItem): { label: string; price: number }[] {
    if (item.pricingMode === 'variant') return item.variantPrices || []
    return [{ label: '', price: item.flatPrice || 0 }]
  }

  // Full Plate keeps protein selection at radio behavior (exactly one);
  // Custom Plate has no protein requirement at all, so it's a free toggle
  // the same as sides already are.
  function pickProtein(itemId: number, variantLabel: string, price: number) {
    if (plateBuilderMode === 'full') {
      setSelectedProteinPicks(new Map([[itemId, { variantLabel, price }]]))
      return
    }
    setSelectedProteinPicks((prev) => {
      const next = new Map(prev)
      const existing = next.get(itemId)
      if (existing && existing.variantLabel === variantLabel) next.delete(itemId)
      else next.set(itemId, { variantLabel, price })
      return next
    })
  }

  function pickSide(itemId: number, variantLabel: string, price: number) {
    setSelectedSidePicks((prev) => {
      const next = new Map(prev)
      const existing = next.get(itemId)
      if (existing && existing.variantLabel === variantLabel) next.delete(itemId)
      else next.set(itemId, { variantLabel, price })
      return next
    })
  }

  function closePlateBuilder() {
    setPlateBuilderMode(null)
    setSelectedProteinPicks(new Map())
    setSelectedSidePicks(new Map())
    setSelectedIndividualPick(null)
  }

  // Each picked protein/side becomes its own cart line (own tax, own real
  // counter_product_id for revenue tracking) -- same reasoning as add-ons --
  // rather than one bundled line, since there's no separate "plate" price,
  // just the sum of real priced parts (see plate_role migration).
  function confirmPlateBuilder(proteins: CatalogItem[], sides: CatalogItem[]) {
    const categoryLabel = plateBuilderMode === 'full' ? 'Full Plate' : plateBuilderMode === 'custom' ? 'Custom Plate' : 'Individual Item'
    if (plateBuilderMode === 'individual') {
      if (!selectedIndividualPick) return
      const item = [...proteins, ...sides].find((i) => i.id === selectedIndividualPick.id)
      if (!item) return
      const name = selectedIndividualPick.variantLabel ? `${item.name} (${selectedIndividualPick.variantLabel})` : item.name
      addToCart(name, categoryLabel, selectedIndividualPick.price, item.recipeId, item.id)
    } else {
      for (const [itemId, pick] of selectedProteinPicks) {
        const item = proteins.find((i) => i.id === itemId)
        if (!item) continue
        const name = pick.variantLabel ? `${item.name} (${pick.variantLabel})` : item.name
        addToCart(name, categoryLabel, pick.price, item.recipeId, item.id)
      }
      for (const [itemId, pick] of selectedSidePicks) {
        const item = sides.find((i) => i.id === itemId)
        if (!item) continue
        const name = pick.variantLabel ? `${item.name} (${pick.variantLabel})` : item.name
        addToCart(name, categoryLabel, pick.price, item.recipeId, item.id)
      }
    }
    closePlateBuilder()
  }

  function changeQty(id: string, delta: number) {
    setCart((prev) => {
      const next = prev.map((l) => (l.id === id ? { ...l, qty: l.qty + delta } : l))
      return next.filter((l) => l.qty > 0)
    })
  }

  const originalSubtotalCents = cart.reduce((sum, l) => sum + lineSubtotalCents(l.price, l.qty), 0)
  // Each line's price scaled down by the discount, rounded to the cent --
  // the same lines (with this price) get sent to the charge/cash-sale
  // routes, so the displayed total always matches what's actually charged.
  const discountedLines = cart.map((l) => ({ ...l, price: Math.round(l.price * (1 - discountPct / 100) * 100) / 100 }))
  const subtotalCents = discountedLines.reduce((sum, l) => sum + lineSubtotalCents(l.price, l.qty), 0)
  const discountCents = originalSubtotalCents - subtotalCents
  const taxCents = discountedLines.reduce((sum, l) => sum + lineTaxCents(l.price, l.qty), 0)
  const totalCents = subtotalCents + taxCents
  const total = totalCents / 100

  // Cash tendered by the customer, parsed defensively -- blank or garbage
  // input reads as 0 rather than NaN, so change-due math never breaks.
  const cashReceivedCents = Math.round((parseFloat(cashReceived) || 0) * 100)
  const changeDueCents = cashReceivedCents - totalCents

  // adminTerminal.js rejects both /charge and /cash-sale outright when the
  // total is zero (e.g. a cart of only $0 items) -- catch it here so the
  // button is just disabled instead of a 400 after the fact.
  const totalIsZero = totalCents <= 0

  // adminTerminal.js's /charge (card only, not /cash-sale) packs the cart
  // into the PaymentIntent's metadata and 400s past Stripe's 500-char
  // metadata-value limit -- mirror that exact shape here so a big cart is
  // caught before pairing the reader, not after.
  const cardMetadataLength = JSON.stringify(
    discountedLines.map((l) => ({ n: l.name, c: l.category, q: l.qty, p: l.price, r: l.recipeId || null, i: l.counterProductId || null, a: l.addonId || null }))
  ).length
  const cardCartTooLarge = paymentMethod === 'card' && cardMetadataLength > 490

  // Pairs with the first available reader on first use, then reuses the
  // same Terminal instance/reader for later charges in this session.
  async function ensureReaderConnected(): Promise<Reader> {
    if (readerRef.current) return readerRef.current

    if (!terminalRef.current) {
      const StripeTerminal = await loadStripeTerminal()
      terminalRef.current = StripeTerminal.create({
        onFetchConnectionToken: async () => {
          const res = await axios.post(`${apiUrl()}/api/admin/terminal/connection-token`, {}, authConfig())
          return res.data.data.secret
        },
        onUnexpectedReaderDisconnect: () => { readerRef.current = null },
      })
    }

    const discovery = await terminalRef.current!.discoverReaders({ simulated: false })
    if ('error' in discovery) throw new Error(discovery.error.message)
    if (discovery.discoveredReaders.length === 0) {
      throw new Error('No reader is paired yet. Register your S700 in Terminal Setup first.')
    }

    const connection = await terminalRef.current!.connectReader(discovery.discoveredReaders[0])
    if ('error' in connection) throw new Error(connection.error.message)
    readerRef.current = connection.reader
    return connection.reader
  }

  async function charge() {
    if (cart.length === 0) return
    const items = discountedLines.map((l) => ({ mealName: l.name, category: l.category, quantity: l.qty, price: l.price, recipeId: l.recipeId, counterProductId: l.counterProductId, addonId: l.addonId }))
    const customerInfo = { customerName: customerName.trim() || undefined, customerPhone: customerPhone.trim() || undefined }

    if (paymentMethod === 'cash') {
      setChargeState('processing')
      setChargeMessage('Recording cash sale…')
      try {
        const res = await axios.post(`${apiUrl()}/api/admin/terminal/cash-sale`, { items, ...customerInfo }, authConfig())
        setTicketNumber(res.data.data.ticketNumber)
        setChargeState('approved')
        setChargeMessage(`${money(total)} cash received`)
        setLastReceipt({
          ticketNumber: res.data.data.ticketNumber,
          items: discountedLines.map((l) => ({ name: l.name, qty: l.qty, price: l.price })),
          subtotalCents,
          discountCents,
          taxCents,
          tipCents: 0,
          totalCents,
          paymentMethod: 'cash',
          customerName,
        })
        setTimeout(() => {
          setCart([])
          setDiscountPct(0)
          setCashReceived('')
          setCustomerName('')
          setCustomerPhone('')
          setChargeState('idle')
        }, 3500)
      } catch (err: any) {
        console.error('Error recording cash sale:', err)
        setChargeState('error')
        setChargeMessage(err.response?.data?.error || 'Failed to record cash sale')
      }
      return
    }

    setChargeState('pairing')
    setChargeMessage('Connecting to reader…')
    try {
      await ensureReaderConnected()

      const chargeRes = await axios.post(`${apiUrl()}/api/admin/terminal/charge`, { items, ...customerInfo }, authConfig())
      const { clientSecret, ticketNumber: newTicketNumber } = chargeRes.data.data
      setTicketNumber(newTicketNumber)

      setChargeState('collecting')
      setChargeMessage('Insert, tap, or swipe on the reader')
      // Tip is calculated on the food subtotal, not sales tax -- the
      // reader's own tipping screen (15/18/20%, set up on the Fit4sure @BP
      // Gas location's Terminal Configuration) adds whatever the customer
      // picks on top of the PaymentIntent's amount automatically.
      const collectResult = await terminalRef.current!.collectPaymentMethod(clientSecret, {
        config_override: { tipping: { eligible_amount: subtotalCents }, update_payment_intent: true },
      })
      if ('error' in collectResult) throw new Error(collectResult.error.message)

      setChargeState('processing')
      setChargeMessage('Processing…')
      const processResult = await terminalRef.current!.processPayment(collectResult.paymentIntent)
      if ('error' in processResult) throw new Error(processResult.error.message)

      const tipCents = (processResult.paymentIntent as any).amount_details?.tip?.amount || 0
      setChargeState('approved')
      setChargeMessage(tipCents > 0 ? `${money(total)} + ${money(tipCents / 100)} tip approved` : `${money(total)} approved`)
      setLastReceipt({
        ticketNumber: newTicketNumber,
        items: discountedLines.map((l) => ({ name: l.name, qty: l.qty, price: l.price })),
        subtotalCents,
        discountCents,
        taxCents,
        tipCents,
        totalCents,
        paymentMethod: 'card',
        customerName,
      })
      setTimeout(() => {
        setCart([])
        setDiscountPct(0)
        setCashReceived('')
        setCustomerName('')
        setCustomerPhone('')
        setChargeState('idle')
      }, 3500)
    } catch (err: any) {
      console.error('Error charging reader:', err)
      setChargeState('error')
      setChargeMessage(err.response?.data?.error || err.message || 'Charge failed')
    }
  }

  if (loading) {
    return <div className="p-8"><p className="text-lg font-extrabold text-[#4B2B1D]">Loading counter…</p></div>
  }
  if (loadError) {
    return <div className="p-8"><p className="text-lg font-extrabold text-[#D62F3D]">{loadError}</p></div>
  }

  const sectionItems = items.filter((i) => i.section === activeSection)
  const visibleHotCase = sectionItems.filter((i) => i.daypart === 'all' || i.daypart === activeDaypart)
  const plateProteins = visibleHotCase.filter((i) => i.plateRole === 'protein')
  const plateSides = visibleHotCase.filter((i) => i.plateRole === 'side')
  const wholeDishHotCase = visibleHotCase.filter((i) => !i.plateRole)

  return (
    <div className="h-screen flex flex-col bg-[#FBF7F0] text-[#4B2B1D]">
      <div className="flex items-center justify-between px-6 py-2 flex-shrink-0 border-b" style={{ background: 'rgba(233, 223, 208, 0.9)', borderColor: '#2E527F' }}>
        <img src="/preview/new-logo.png" alt="Fit For Sure" className="h-12 w-auto" />
        <div className="flex items-center gap-2.5">
          {lastReceipt && (
            <button
              onClick={printReceipt}
              disabled={printState === 'printing'}
              className="text-xs font-bold px-3 py-1.5 rounded-full border-2 border-[#2E527F] text-[#2E527F] disabled:opacity-50"
            >
              {printState === 'printing' ? 'Printing…' : printState === 'done' ? 'Printed ✓' : `Print receipt #${lastReceipt.ticketNumber}`}
            </button>
          )}
          <button
            onClick={() => { setPrinterIpDraft(printerIp); setShowPrinterSettings(true) }}
            className="text-xs font-bold px-3 py-1.5 rounded-full text-[#6B4E3D] bg-[#F7F1E6]"
          >
            {printerIp ? `Printer: ${printerIp}` : 'Set up printer'}
          </button>
          <span className={`text-xs font-bold px-3 py-1.5 rounded-full ${chargeState === 'idle' ? 'text-[#6B4E3D] bg-[#F7F1E6]' : 'text-white bg-[#2E527F]'}`}>
            {chargeState === 'idle'
              ? paymentMethod === 'card' ? 'Reader: tap Charge to pair' : 'Cash sale selected'
              : chargeMessage}
          </span>
        </div>
      </div>
      {printState === 'error' && (
        <div className="px-6 py-2 flex-shrink-0 bg-[#FCEAEA] border-b border-[#D62F3D]">
          <p className="text-sm font-semibold text-[#D62F3D]">{printMessage}</p>
        </div>
      )}

      <div className="flex flex-1 min-h-0">
        <div className="flex-1 flex flex-col bg-[#FFF8EF] text-[#4B2B1D] min-w-0">
          <div className="flex items-center justify-between px-5 pt-4 gap-3">
            <div className="flex gap-2 overflow-x-auto">
              {SECTIONS.map((s) => (
                <button
                  key={s.key}
                  onClick={() => { setView('catalog'); setActiveSection(s.key); setExpandedId(null) }}
                  className={`font-bold text-base px-6 py-3.5 rounded-t-xl whitespace-nowrap ${view === 'catalog' && activeSection === s.key ? 'bg-[#2E527F] text-white' : 'bg-[#F7F1E6] text-[#6B4E3D] opacity-70'}`}
                >
                  {s.label}
                </button>
              ))}
              <button
                onClick={() => setView('inventory')}
                className={`font-bold text-base px-6 py-3.5 rounded-t-xl whitespace-nowrap ${view === 'inventory' ? 'bg-[#2E527F] text-white' : 'bg-[#F7F1E6] text-[#6B4E3D] opacity-70'}`}
              >
                Inventory
              </button>
            </div>
            {view === 'catalog' && activeSection === 'hot_case' && (
              <div className="flex gap-2 flex-shrink-0">
                {(['breakfast', 'lunch'] as const).map((dp) => (
                  <button
                    key={dp}
                    onClick={() => setActiveDaypart(dp)}
                    className={`text-base font-bold px-6 py-3 rounded-full border-2 border-[#2E527F] ${activeDaypart === dp ? 'bg-[#2E527F] text-white' : 'text-[#2E527F]'}`}
                  >
                    {dp === 'breakfast' ? 'Breakfast' : 'Lunch'}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="flex-1 overflow-y-auto p-5">
            {view === 'inventory' ? (
              <InventoryView rows={stockRows} loading={stockLoading} onSave={saveStock} />
            ) : activeSection === 'hot_case' ? (
              <>
                {(plateProteins.length > 0 || plateSides.length > 0) && (
                  <div className="flex gap-3.5 mb-5">
                    {(['full', 'custom', 'individual'] as const).map((mode) => (
                      <button
                        key={mode}
                        onClick={() => setPlateBuilderMode(mode)}
                        className="rounded-2xl border-2 border-[#2E527F] bg-white px-6 py-5 text-left flex-1 max-w-[260px]"
                      >
                        <p className="font-extrabold text-lg text-[#2E527F]">{mode === 'full' ? 'Full Plate' : mode === 'custom' ? 'Custom Plate' : 'Individual Item'}</p>
                        <p className="text-sm font-semibold text-[#9A7E6F] mt-1">
                          {mode === 'full' ? '1 protein + 3 sides' : mode === 'custom' ? 'Pick anything, any amount' : 'One item alone'}
                        </p>
                      </button>
                    ))}
                  </div>
                )}
              <div className="grid gap-3.5" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(225px, 1fr))' }}>
                {wholeDishHotCase.length === 0 && plateProteins.length === 0 && plateSides.length === 0 && <p className="text-sm italic text-[#9A7E6F]">No {activeDaypart} items on the Hot Case right now.</p>}
                {wholeDishHotCase.map((item) => {
                  const soldOut = item.stockOnHand === 0
                  if (item.pricingMode === 'flat') {
                    return (
                      <button
                        key={item.id}
                        disabled={soldOut}
                        onClick={() => (addons.length > 0 || item.includedChoice) ? setAddonModalItem(item) : addToCart(item.name, item.productType || 'Hot Case', item.flatPrice || 0, item.recipeId, item.id)}
                        className={`bg-white border rounded-2xl p-5 flex flex-col gap-3 text-left ${soldOut ? 'border-[#E4C9A1] opacity-45' : 'border-[#E4C9A1]'}`}
                      >
                        <p className="font-bold text-lg leading-tight text-[#4B2B1D]">{item.name}</p>
                        {soldOut ? <p className="font-bold text-[#D62F3D] mt-auto">Sold out</p> : <p className="font-bold text-[#2E527F] mt-auto">{money(item.flatPrice || 0)}</p>}
                      </button>
                    )
                  }
                  if (item.pricingMode === 'variant') {
                    const variants = item.variantPrices || []
                    return (
                      <button key={item.id} disabled={soldOut} onClick={() => setVariantModalItem(item)} className={`bg-white border border-[#E4C9A1] rounded-2xl p-5 flex flex-col gap-3 text-left ${soldOut ? 'opacity-45' : ''}`}>
                        <p className="font-bold text-lg leading-tight text-[#4B2B1D]">{item.name}</p>
                        {soldOut ? <p className="font-bold text-[#D62F3D] mt-auto">Sold out</p> : (
                          <>
                            <p className="text-xs font-semibold text-[#9A7E6F]">{variants.length} sizes</p>
                            <p className="font-bold text-[#2E527F] mt-auto">from {money(Math.min(...variants.map((v) => v.price)))}</p>
                          </>
                        )}
                      </button>
                    )
                  }
                  const isOpen = expandedId === item.id
                  const prices = item.formatPrices || {}
                  return (
                    <div key={item.id} onClick={() => setExpandedId(isOpen ? null : item.id)} className={`bg-white border rounded-2xl p-5 flex flex-col gap-3 cursor-pointer ${isOpen ? 'border-[#2E527F] shadow-md' : 'border-[#E4C9A1]'}`}>
                      <p className="font-bold text-lg leading-tight text-[#4B2B1D]">{item.name}</p>
                      {isOpen ? (
                        <div className="flex flex-wrap gap-1.5">
                          {Object.entries(prices).map(([cat, price]) => (
                            <button
                              key={cat}
                              onClick={(e) => { e.stopPropagation(); addToCart(item.name, cat, price, item.recipeId, item.id) }}
                              className="border-2 border-[#2E527F] text-[#2E527F] font-bold text-sm px-4 py-2.5 rounded-full"
                            >
                              {cat} · {money(price)}
                            </button>
                          ))}
                        </div>
                      ) : (
                        <>
                          <p className="text-xs font-semibold text-[#9A7E6F]">{Object.keys(prices).length} formats</p>
                          <p className="font-bold text-[#2E527F] mt-auto">from {money(Math.min(...Object.values(prices)))}</p>
                        </>
                      )}
                    </div>
                  )
                })}
              </div>
              </>
            ) : (
              Array.from(new Set(sectionItems.map((i) => i.productType).filter((c): c is string => !!c))).sort().map((cat) => {
                const catItems = sectionItems.filter((i) => i.productType === cat)
                return (
                  <div key={cat} className="mb-5">
                    <h3 className="text-xs font-extrabold uppercase tracking-wide text-[#9A7E6F] mb-2">{cat}</h3>
                    <div className="grid gap-3.5" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(225px, 1fr))' }}>
                      {catItems.map((item) => {
                        const soldOut = item.stockOnHand === 0
                        if (item.pricingMode !== 'variant') {
                          return (
                            <button
                              key={item.id}
                              disabled={soldOut}
                              onClick={() => addToCart(item.name, item.productType || cat, item.flatPrice || 0, item.recipeId, item.id)}
                              className={`bg-white border border-[#E4C9A1] rounded-2xl p-5 flex flex-col gap-3 text-left ${soldOut ? 'opacity-45' : ''}`}
                            >
                              <p className="font-bold text-lg leading-tight text-[#4B2B1D]">{item.name}</p>
                              {soldOut ? <p className="font-bold text-[#D62F3D] mt-auto">Sold out</p> : <p className="font-bold text-[#2E527F] mt-auto">{money(item.flatPrice || 0)}</p>}
                            </button>
                          )
                        }
                        const variants = item.variantPrices || []
                        return (
                          <button key={item.id} disabled={soldOut} onClick={() => setVariantModalItem(item)} className={`bg-white border border-[#E4C9A1] rounded-2xl p-5 flex flex-col gap-3 text-left ${soldOut ? 'opacity-45' : ''}`}>
                            <p className="font-bold text-lg leading-tight text-[#4B2B1D]">{item.name}</p>
                            {soldOut ? <p className="font-bold text-[#D62F3D] mt-auto">Sold out</p> : (
                              <>
                                <p className="text-xs font-semibold text-[#9A7E6F]">{variants.length} sizes</p>
                                <p className="font-bold text-[#2E527F] mt-auto">from {money(Math.min(...variants.map((v) => v.price)))}</p>
                              </>
                            )}
                          </button>
                        )
                      })}
                    </div>
                  </div>
                )
              })
            )}
          </div>
        </div>

        <div className="w-[400px] flex-shrink-0 flex flex-col border-l" style={{ background: 'rgba(233, 223, 208, 0.9)', borderColor: '#2E527F' }}>
          <div className="px-5 pt-4 pb-3.5 border-b border-[#B9A88F]">
            <p className="font-extrabold text-[#4B2B1D]">Current sale</p>
          </div>
          <div className="flex-1 overflow-y-auto px-3.5 py-2">
            {cart.length === 0 ? (
              <p className="text-center text-[#9A7E6F] text-sm font-semibold py-10 px-2.5">Tap items from the menu<br />to start this sale</p>
            ) : cart.map((l) => (
              <div key={l.id} className="flex items-center gap-2.5 py-3.5 px-1.5 border-b border-[#B9A88F]">
                <div className="flex-1 min-w-0">
                  <p className="font-bold text-base truncate text-[#4B2B1D]">{l.name}</p>
                  <p className="text-sm text-[#9A7E6F] mt-0.5">{l.category}</p>
                </div>
                <div className="flex items-center gap-1 flex-shrink-0">
                  <button onClick={() => changeQty(l.id, -1)} className="w-11 h-11 rounded-lg bg-white border border-[#B9A88F] font-bold text-xl text-[#4B2B1D]">–</button>
                  <span className="w-7 text-center font-bold text-lg tabular-nums text-[#4B2B1D]">{l.qty}</span>
                  <button onClick={() => changeQty(l.id, 1)} className="w-11 h-11 rounded-lg bg-white border border-[#B9A88F] font-bold text-xl text-[#4B2B1D]">+</button>
                </div>
                <p className="w-16 text-right font-bold tabular-nums text-base text-[#4B2B1D]">{money(l.price * l.qty)}</p>
              </div>
            ))}
          </div>
          <div className="px-5 pt-4 pb-5 border-t border-[#B9A88F]">
            <div className="flex gap-1.5 mb-3">
              <input
                value={customerName}
                onChange={(e) => setCustomerName(e.target.value)}
                disabled={chargeState !== 'idle' && chargeState !== 'error'}
                placeholder="Name for the order"
                className="flex-1 min-w-0 rounded-xl border border-[#B9A88F] bg-white px-4 py-3 text-base font-semibold text-[#4B2B1D] disabled:opacity-60"
              />
              <input
                value={customerPhone}
                onChange={(e) => setCustomerPhone(e.target.value)}
                disabled={chargeState !== 'idle' && chargeState !== 'error'}
                placeholder="Phone (optional)"
                className="w-36 flex-shrink-0 rounded-xl border border-[#B9A88F] bg-white px-4 py-3 text-base font-semibold text-[#4B2B1D] disabled:opacity-60"
              />
            </div>
            <button
              onClick={() => setDiscountPct((p) => (p === 10 ? 0 : 10))}
              disabled={chargeState !== 'idle' && chargeState !== 'error'}
              className={`w-full rounded-xl py-2.5 text-sm font-bold border-2 mb-3 disabled:opacity-60 ${discountPct === 10 ? 'bg-[#2E527F] border-[#2E527F] text-white' : 'border-[#B9A88F] text-[#6B4E3D]'}`}
            >
              {discountPct === 10 ? '10% off applied — tap to remove' : 'Apply 10% off'}
            </button>
            <div className="flex justify-between text-base font-semibold text-[#6B4E3D] mb-1">
              <span>Subtotal</span>
              <span className="tabular-nums">{money(originalSubtotalCents / 100)}</span>
            </div>
            {discountPct > 0 && (
              <div className="flex justify-between text-base font-semibold text-[#2E527F] mb-1">
                <span>Discount ({discountPct}%)</span>
                <span className="tabular-nums">−{money(discountCents / 100)}</span>
              </div>
            )}
            <div className="flex justify-between text-base font-semibold text-[#6B4E3D] mb-3">
              <span>Tax (7%)</span>
              <span className="tabular-nums">{money(taxCents / 100)}</span>
            </div>
            <div className="flex justify-between items-baseline mb-4">
              <span className="text-[#6B4E3D] font-bold text-base">TOTAL</span>
              <span className="font-black text-4xl tabular-nums text-[#4B2B1D]">{money(total)}</span>
            </div>
            <div className="flex gap-2 mb-3.5">
              {(['card', 'cash'] as const).map((m) => (
                <button
                  key={m}
                  onClick={() => setPaymentMethod(m)}
                  disabled={chargeState !== 'idle' && chargeState !== 'error'}
                  className={`flex-1 rounded-xl py-3.5 text-base font-bold border-2 disabled:opacity-60 ${paymentMethod === m ? 'bg-[#2E527F] border-[#2E527F] text-white' : 'border-[#B9A88F] text-[#6B4E3D]'}`}
                >
                  {m === 'card' ? 'Card' : 'Cash'}
                </button>
              ))}
            </div>
            {paymentMethod === 'cash' && (
              <div className="mb-3.5">
                <input
                  value={cashReceived}
                  onChange={(e) => setCashReceived(e.target.value)}
                  disabled={chargeState !== 'idle' && chargeState !== 'error'}
                  placeholder="Cash received from customer"
                  inputMode="decimal"
                  className="w-full rounded-xl border border-[#B9A88F] bg-white px-4 py-3 text-base font-semibold text-[#4B2B1D] disabled:opacity-60"
                />
                {cashReceivedCents > 0 && (
                  <div className={`flex justify-between items-baseline mt-2 px-1 ${changeDueCents < 0 ? 'text-[#D62F3D]' : 'text-[#2F7A4D]'}`}>
                    <span className="font-bold text-base">{changeDueCents < 0 ? 'Still owed' : 'Change due'}</span>
                    <span className="font-black text-2xl tabular-nums">{money(Math.abs(changeDueCents) / 100)}</span>
                  </div>
                )}
              </div>
            )}
            <button
              onClick={charge}
              disabled={cart.length === 0 || (chargeState !== 'idle' && chargeState !== 'error') || (paymentMethod === 'cash' && changeDueCents < 0) || totalIsZero || cardCartTooLarge}
              className="w-full rounded-2xl bg-[#CE711B] disabled:bg-[#B9A88F] disabled:text-[#F7F1E6] text-white font-bold text-xl py-5"
            >
              {cart.length === 0
                ? 'Add items to charge'
                : totalIsZero
                  ? 'Cart total is $0'
                  : cardCartTooLarge
                    ? 'Too many items for one card sale'
                    : paymentMethod === 'cash'
                      ? (changeDueCents < 0 ? 'Not enough cash entered' : `Record ${money(total)} cash`)
                      : `Charge ${money(total)}`}
            </button>
            {cardCartTooLarge && (
              <p className="text-[#D62F3D] text-sm font-semibold mt-2.5">This cart is too large for one card sale (Stripe's receipt limit) -- switch to Cash, or split it into two sales.</p>
            )}
            {chargeState === 'error' && <p className="text-[#D62F3D] text-sm font-semibold mt-2.5">{chargeMessage}</p>}
            <button onClick={() => { setCart([]); setDiscountPct(0); setCashReceived('') }} className="w-full text-[#9A7E6F] text-sm font-semibold mt-3 py-2">Clear sale</button>
          </div>
        </div>
      </div>

      {variantModalItem && (
        <div className="fixed inset-0 bg-[#4B2B1D]/60 flex items-center justify-center z-10" onClick={() => setVariantModalItem(null)}>
          <div className="bg-[#FFF8EF] text-[#4B2B1D] rounded-3xl p-8 min-w-[380px] max-w-[480px] max-h-[88vh] overflow-y-auto border border-[#E4C9A1]" onClick={(e) => e.stopPropagation()}>
            <p className="font-extrabold text-xl mb-5">{variantModalItem.name}</p>
            <div className="flex flex-col gap-2.5">
              {(variantModalItem.variantPrices || []).map((v) => (
                <button
                  key={v.label}
                  onClick={() => {
                    addToCart(`${variantModalItem.name} (${v.label})`, variantModalItem.productType || 'Hot Case', v.price, variantModalItem.recipeId, variantModalItem.id)
                    setVariantModalItem(null)
                  }}
                  className="flex items-center justify-between rounded-2xl border-2 border-[#2E527F] px-6 py-4 text-[#2E527F] font-bold text-lg"
                >
                  <span>{v.label}</span>
                  <span>{money(v.price)}</span>
                </button>
              ))}
            </div>
            <button onClick={() => setVariantModalItem(null)} className="w-full text-center text-[#9A7E6F] text-base font-semibold mt-5 py-2">Cancel</button>
          </div>
        </div>
      )}

      {addonModalItem && (
        <div className="fixed inset-0 bg-[#4B2B1D]/60 flex items-center justify-center z-10" onClick={() => { setAddonModalItem(null); setSelectedAddonIds(new Set()); setSelectedIncludedChoice(null) }}>
          <div className="bg-[#FFF8EF] text-[#4B2B1D] rounded-3xl p-8 w-[92vw] max-w-[1100px] max-h-[90vh] overflow-y-auto border border-[#E4C9A1]" onClick={(e) => e.stopPropagation()}>
            <p className="font-extrabold text-2xl">{addonModalItem.name}</p>
            <p className="font-bold text-lg text-[#2E527F] mb-5">{money(addonModalItem.flatPrice || 0)}</p>

            {addonModalItem.includedChoice && (
              <div className="mb-6">
                <p className="text-xs font-bold uppercase tracking-wide text-[#9A7E6F] mb-2.5">
                  Choice of {addonModalItem.includedChoice.groupName.toLowerCase()} — included
                </p>
                <div className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))' }}>
                  {addonModalItem.includedChoice.options.map((option) => {
                    const selected = selectedIncludedChoice === option
                    return (
                      <button
                        key={option}
                        onClick={() => setSelectedIncludedChoice(option)}
                        className={`flex items-center justify-between rounded-xl border-2 px-5 py-4 font-semibold text-base ${selected ? 'bg-[#16A34A] border-[#16A34A] text-white' : 'border-[#B9A88F] text-[#4B2B1D]'}`}
                      >
                        <span>{option}</span>
                        <span>{selected ? '✓' : ''}</span>
                      </button>
                    )
                  })}
                </div>
              </div>
            )}

            {addons.length > 0 && (
              <>
                <p className="text-xs font-bold uppercase tracking-wide text-[#9A7E6F] mb-2.5">Make it yours — add-ons</p>
                <div className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))' }}>
                  {addons.map((addon) => {
                    const selected = selectedAddonIds.has(addon.id)
                    return (
                      <button
                        key={addon.id}
                        onClick={() => toggleAddon(addon.id)}
                        className={`flex items-center justify-between rounded-xl border-2 px-5 py-4 font-semibold text-base ${selected ? 'bg-[#2E527F] border-[#2E527F] text-white' : 'border-[#B9A88F] text-[#4B2B1D]'}`}
                      >
                        <span>{addon.name}</span>
                        <span>+{money(addon.price)}</span>
                      </button>
                    )
                  })}
                </div>
              </>
            )}

            {addonModalItem.includedChoice && !selectedIncludedChoice && (
              <p className="text-sm font-semibold text-[#D62F3D] mt-4">Pick a {addonModalItem.includedChoice.groupName.toLowerCase()} to continue.</p>
            )}
            <button
              onClick={confirmAddonSelection}
              disabled={!!addonModalItem.includedChoice && !selectedIncludedChoice}
              className="w-full rounded-2xl bg-[#CE711B] disabled:bg-[#B9A88F] text-white font-bold text-xl py-4 mt-4"
            >
              Add to order
            </button>
            <button onClick={() => { setAddonModalItem(null); setSelectedAddonIds(new Set()); setSelectedIncludedChoice(null) }} className="w-full text-center text-[#9A7E6F] text-base font-semibold mt-3 py-2">Cancel</button>
          </div>
        </div>
      )}

      {plateBuilderMode && (() => {
        const sideCountValid = plateBuilderMode === 'full' ? selectedSidePicks.size === 3 : plateBuilderMode === 'custom' ? true : true
        const proteinValid = plateBuilderMode === 'full' ? selectedProteinPicks.size === 1 : true
        const valid =
          plateBuilderMode === 'individual'
            ? selectedIndividualPick != null
            : plateBuilderMode === 'custom'
              ? selectedProteinPicks.size + selectedSidePicks.size >= 1
              : proteinValid && sideCountValid
        const total =
          plateBuilderMode === 'individual'
            ? selectedIndividualPick?.price || 0
            : [...selectedProteinPicks.values(), ...selectedSidePicks.values()].reduce((sum, p) => sum + p.price, 0)

        // One item's name + its size chips (Regular/Large, or a single
        // unlabeled chip for a flat-priced item) -- shared by every list in
        // this modal so protein/side/individual rows render identically.
        // Full-width chips (not a cramped row of pills) so each size is a
        // real, fast touch target on the counter iPad.
        function renderRow(item: CatalogItem, isPicked: (variantLabel: string) => boolean, onPick: (variantLabel: string, price: number) => void, disabledWhole: boolean) {
          const soldOut = item.stockOnHand === 0
          const sizes = itemSizes(item)
          return (
            <div key={item.id} className={`rounded-2xl border-2 px-5 py-4 ${(soldOut || disabledWhole) ? 'opacity-45 border-[#B9A88F]' : 'border-[#B9A88F]'}`}>
              <p className="font-bold text-lg text-[#4B2B1D] mb-2.5">{item.name}{soldOut ? ' (Sold out)' : ''}</p>
              <div className="flex gap-2.5 flex-wrap">
                {sizes.map((size) => {
                  const picked = isPicked(size.label)
                  return (
                    <button
                      key={size.label || 'default'}
                      disabled={soldOut || disabledWhole}
                      onClick={() => onPick(size.label, size.price)}
                      className={`flex-1 min-w-[130px] rounded-xl border-2 px-4 py-3.5 text-base font-bold ${picked ? 'bg-[#2E527F] border-[#2E527F] text-white' : 'border-[#B9A88F] text-[#4B2B1D]'}`}
                    >
                      {size.label ? `${size.label} ${money(size.price)}` : money(size.price)}
                    </button>
                  )
                })}
              </div>
            </div>
          )
        }

        return (
          <div className="fixed inset-0 bg-[#4B2B1D]/60 flex items-center justify-center z-10" onClick={closePlateBuilder}>
            <div className="bg-[#FFF8EF] text-[#4B2B1D] rounded-3xl p-8 w-[92vw] max-w-[1200px] max-h-[90vh] overflow-y-auto border border-[#E4C9A1]" onClick={(e) => e.stopPropagation()}>
              <p className="font-extrabold text-2xl mb-1">{plateBuilderMode === 'full' ? 'Full Plate' : plateBuilderMode === 'custom' ? 'Custom Plate' : 'Individual Item'}</p>
              <p className="text-sm font-semibold text-[#9A7E6F] mb-5">
                {plateBuilderMode === 'full' ? 'Pick 1 protein and exactly 3 sides' : plateBuilderMode === 'custom' ? 'Pick anything you want, any amount' : 'Pick one item'}
              </p>

              {plateBuilderMode === 'individual' ? (
                <>
                  <p className="text-xs font-bold uppercase tracking-wide text-[#9A7E6F] mb-2.5">Proteins</p>
                  <div className="grid gap-3 mb-5" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(340px, 1fr))' }}>
                    {plateProteins.map((item) =>
                      renderRow(
                        item,
                        (label) => selectedIndividualPick?.id === item.id && selectedIndividualPick?.variantLabel === label,
                        (variantLabel, price) => setSelectedIndividualPick({ id: item.id, variantLabel, price }),
                        false
                      )
                    )}
                  </div>
                  <p className="text-xs font-bold uppercase tracking-wide text-[#9A7E6F] mb-2.5">Sides</p>
                  <div className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(340px, 1fr))' }}>
                    {plateSides.map((item) =>
                      renderRow(
                        item,
                        (label) => selectedIndividualPick?.id === item.id && selectedIndividualPick?.variantLabel === label,
                        (variantLabel, price) => setSelectedIndividualPick({ id: item.id, variantLabel, price }),
                        false
                      )
                    )}
                  </div>
                </>
              ) : (
                <>
                  <p className="text-xs font-bold uppercase tracking-wide text-[#9A7E6F] mb-2.5">
                    {plateBuilderMode === 'full' ? 'Choice of protein' : `Proteins (${selectedProteinPicks.size} picked, optional)`}
                  </p>
                  <div className="grid gap-3 mb-5" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(340px, 1fr))' }}>
                    {plateProteins.map((item) =>
                      renderRow(
                        item,
                        (label) => selectedProteinPicks.get(item.id)?.variantLabel === label,
                        (variantLabel, price) => pickProtein(item.id, variantLabel, price),
                        false
                      )
                    )}
                  </div>
                  <p className="text-xs font-bold uppercase tracking-wide text-[#9A7E6F] mb-2.5">
                    {plateBuilderMode === 'full' ? `Sides (${selectedSidePicks.size}/3)` : `Sides (${selectedSidePicks.size} picked)`}
                  </p>
                  <div className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(340px, 1fr))' }}>
                    {plateSides.map((item) => {
                      const atFullLimit = plateBuilderMode === 'full' && selectedSidePicks.size >= 3 && !selectedSidePicks.has(item.id)
                      return renderRow(
                        item,
                        (label) => selectedSidePicks.get(item.id)?.variantLabel === label,
                        (variantLabel, price) => pickSide(item.id, variantLabel, price),
                        atFullLimit
                      )
                    })}
                  </div>
                </>
              )}

              <div className="flex items-center justify-between mt-6 mb-2 text-lg font-bold text-[#4B2B1D]">
                <span>Total</span><span>{money(total)}</span>
              </div>
              <button
                onClick={() => confirmPlateBuilder(plateProteins, plateSides)}
                disabled={!valid}
                className="w-full rounded-2xl bg-[#CE711B] disabled:bg-[#B9A88F] text-white font-bold text-xl py-4 mt-2"
              >
                Add to order
              </button>
              <button onClick={closePlateBuilder} className="w-full text-center text-[#9A7E6F] text-base font-semibold mt-3 py-2">Cancel</button>
            </div>
          </div>
        )
      })()}

      {showPrinterSettings && (
        <div className="fixed inset-0 bg-[#4B2B1D]/60 flex items-center justify-center z-20" onClick={() => setShowPrinterSettings(false)}>
          <div className="bg-[#FFF8EF] text-[#4B2B1D] rounded-3xl p-8 min-w-[380px] max-w-[480px] border border-[#E4C9A1]" onClick={(e) => e.stopPropagation()}>
            <p className="font-extrabold text-xl mb-2">Receipt printer</p>
            <p className="text-sm font-semibold text-[#9A7E6F] mb-5">
              The TM-m30III's IP address on this storefront's Wi-Fi, from its WebConfig status sheet. Must be reachable over HTTPS.
            </p>
            <input
              value={printerIpDraft}
              onChange={(e) => setPrinterIpDraft(e.target.value)}
              placeholder="e.g. 192.168.1.50"
              className="w-full rounded-xl border border-[#B9A88F] bg-white px-4 py-3 text-base font-semibold text-[#4B2B1D] mb-5"
            />
            <button onClick={savePrinterIp} className="w-full rounded-2xl bg-[#CE711B] text-white font-bold text-lg py-4">Save</button>
            <button onClick={() => setShowPrinterSettings(false)} className="w-full text-center text-[#9A7E6F] text-base font-semibold mt-3 py-2">Cancel</button>
          </div>
        </div>
      )}

      {chargeState !== 'idle' && chargeState !== 'error' && (
        <div className="fixed inset-0 bg-[#4B2B1D]/60 flex items-center justify-center">
          <div className="bg-[#FFF8EF] text-[#4B2B1D] rounded-3xl px-12 py-11 text-center min-w-[320px] border border-[#E4C9A1]">
            {chargeState === 'approved' ? (
              <div className="w-14 h-14 mx-auto mb-4 rounded-full bg-[#2F7A4D] flex items-center justify-center">
                <svg width="28" height="28" viewBox="0 0 24 24" fill="none"><path d="M5 13l4 4L19 7" stroke="#fff" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" /></svg>
              </div>
            ) : (
              <div className="w-11 h-11 mx-auto mb-4 rounded-full border-[5px] border-[#E4C9A1] border-t-[#2E527F] animate-spin" />
            )}
            {chargeState === 'approved' && ticketNumber != null && (
              <p className="font-black text-3xl mb-1.5 text-[#2E527F]">Order #{ticketNumber}</p>
            )}
            <p className="font-bold text-lg">{chargeMessage}</p>
            {chargeState === 'approved' && customerName.trim() && (
              <p className="text-sm font-semibold text-[#6B4E3D] mt-1">{customerName.trim()}</p>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

// Daily per-item unit counts ("Egg Platter: 7 left today") -- editable right
// from the counter, resets each day since it's keyed on today's date
// server-side. A row with no count yet shows "Not tracked" (sells without
// limit); entering a number here is what opts an item in for today.
function InventoryView({ rows, loading, onSave }: { rows: StockRow[]; loading: boolean; onSave: (id: number, quantityOnHand: number) => void }) {
  const [drafts, setDrafts] = useState<Record<number, string>>({})

  if (loading) return <p className="text-sm italic text-[#9A7E6F]">Loading today's stock…</p>
  if (rows.length === 0) return <p className="text-sm italic text-[#9A7E6F]">No counter products yet.</p>

  const sections: { key: StockRow['section']; label: string }[] = [
    { key: 'hot_case', label: 'Hot Case' },
    { key: 'grab_go_hot', label: 'Grab & Go — Hot' },
    { key: 'grab_go_cold', label: 'Grab & Go — Cold' },
  ]

  return (
    <div className="max-w-xl">
      {sections.map((s) => {
        const sectionRows = rows.filter((r) => r.section === s.key)
        if (sectionRows.length === 0) return null
        return (
          <div key={s.key} className="mb-6">
            <h3 className="text-xs font-extrabold uppercase tracking-wide text-[#9A7E6F] mb-2">{s.label}</h3>
            <div className="rounded-2xl border border-[#E4C9A1] overflow-hidden bg-white">
              {sectionRows.map((row, idx) => {
                const draft = drafts[row.id]
                const value = draft !== undefined ? draft : (row.quantityOnHand ?? '')
                return (
                  <div key={row.id} className={`flex items-center gap-3 px-4 py-3 ${idx > 0 ? 'border-t border-[#E4C9A1]' : ''}`}>
                    <p className="flex-1 font-bold text-[#4B2B1D] truncate">{row.name}</p>
                    <p className="text-xs font-semibold text-[#9A7E6F] w-24 text-right">
                      {row.quantityOnHand === null ? 'Not tracked' : row.quantityOnHand === 0 ? 'Sold out' : `${row.quantityOnHand} left`}
                    </p>
                    <input
                      type="number"
                      min={0}
                      value={value}
                      placeholder="—"
                      onChange={(e) => setDrafts({ ...drafts, [row.id]: e.target.value })}
                      className="w-20 rounded-lg border border-[#B9A88F] px-2 py-1.5 text-sm font-semibold text-right text-[#4B2B1D]"
                    />
                    <button
                      onClick={() => {
                        const n = Number(draft)
                        if (draft === undefined || draft === '' || !Number.isInteger(n) || n < 0) return
                        onSave(row.id, n)
                        setDrafts((d) => { const next = { ...d }; delete next[row.id]; return next })
                      }}
                      disabled={draft === undefined || draft === ''}
                      className="text-xs font-bold rounded-lg px-3 py-1.5 whitespace-nowrap bg-[#2E527F] text-white disabled:opacity-40"
                    >
                      Set
                    </button>
                  </div>
                )
              })}
            </div>
          </div>
        )
      })}
    </div>
  )
}
