import { useState, useEffect, useCallback } from 'react'
import { useSearchParams } from 'react-router-dom'
import axios from 'axios'

// Real, unauthenticated customer takeout ordering page -- the flyer's QR
// code (Build Your Plate / Hot Case / Grab & Go) lands here. Deliberately
// not the same page as the admin counter POS (Pos.tsx): no Stripe
// Terminal reader, no cash option, no staff-only Inventory tab -- payment
// is a real Stripe Checkout redirect, and every price is re-verified
// server-side (publicCounterOrdering.js) since this request has no admin
// trust behind it. Pulls the exact same live catalog the counter POS
// does (GET /api/public/counter-catalog, backed by the same
// getLiveCatalog() the admin route uses), so a customer never sees a
// different menu or price than what's actually on the counter.

type CatalogItem = {
  id: number
  name: string
  recipeId: number | null
  section: 'hot_case' | 'grab_go_hot' | 'grab_go_cold'
  productType: string | null
  daypart: 'breakfast' | 'lunch' | 'all'
  pricingMode: 'flat' | 'format' | 'variant'
  flatPrice: number | null
  formatPrices: Record<string, number> | null
  variantPrices: { label: string; price: number }[] | null
  includedChoice: { groupName: string; options: string[] } | null
  stockOnHand: number | null
  plateRole: 'protein' | 'side' | null
}

type PlateBuilderMode = 'full' | 'custom' | 'individual'

// variantLabel: which size/variant was picked (null for flat-priced and
// format-priced lines) -- the one thing this page's cart carries that the
// staff POS's doesn't, since the server here must re-derive every price
// from (counterProductId, variantLabel) or (counterProductId, category)
// rather than trusting a client-supplied number.
type CartLine = {
  id: string
  name: string
  category: string
  recipeId: number | null
  counterProductId: number | null
  addonId: number | null
  variantLabel: string | null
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
function money(n: number) {
  return `$${n.toFixed(2)}`
}

const SALES_TAX_RATE = 0.07
function lineSubtotalCents(price: number, qty: number) {
  return Math.round(price * 100) * qty
}
function lineTaxCents(price: number, qty: number) {
  return Math.round(lineSubtotalCents(price, qty) * SALES_TAX_RATE)
}

type PlaceOrderState = 'idle' | 'placing' | 'error'

export default function CustomerOrderPage() {
  const [searchParams] = useSearchParams()
  const paidTicket = searchParams.get('paid') === '1' ? searchParams.get('ticket') : null
  const wasCancelled = searchParams.get('cancelled') === '1'

  const [items, setItems] = useState<CatalogItem[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [activeSection, setActiveSection] = useState<CatalogItem['section']>('hot_case')
  const [activeDaypart, setActiveDaypart] = useState<'breakfast' | 'lunch'>('lunch')
  const [expandedId, setExpandedId] = useState<number | null>(null)
  const [variantModalItem, setVariantModalItem] = useState<CatalogItem | null>(null)
  const [addons, setAddons] = useState<Addon[]>([])
  const [addonModalItem, setAddonModalItem] = useState<CatalogItem | null>(null)
  const [selectedAddonIds, setSelectedAddonIds] = useState<Set<number>>(new Set())
  const [selectedIncludedChoice, setSelectedIncludedChoice] = useState<string | null>(null)
  const [plateBuilderMode, setPlateBuilderMode] = useState<PlateBuilderMode | null>(null)
  const [selectedProteinPicks, setSelectedProteinPicks] = useState<Map<number, { variantLabel: string; price: number }>>(new Map())
  const [selectedSidePicks, setSelectedSidePicks] = useState<Map<number, { variantLabel: string; price: number }>>(new Map())
  const [selectedIndividualPick, setSelectedIndividualPick] = useState<{ id: number; variantLabel: string; price: number } | null>(null)
  const [cart, setCart] = useState<CartLine[]>([])
  const [customerName, setCustomerName] = useState('')
  const [customerPhone, setCustomerPhone] = useState('')
  const [placeOrderState, setPlaceOrderState] = useState<PlaceOrderState>('idle')
  const [placeOrderMessage, setPlaceOrderMessage] = useState('')
  const [cartReviewOpen, setCartReviewOpen] = useState(false)

  const load = useCallback(async () => {
    try {
      const res = await axios.get(`${apiUrl()}/api/public/counter-catalog`)
      setItems(res.data.data.items)
      setAddons(res.data.data.addons || [])
      setActiveDaypart(res.data.data.currentDaypart)
    } catch (err) {
      console.error('Error loading public counter catalog:', err)
      setLoadError('Failed to load the menu. Please refresh.')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { load() }, [load])

  function addToCart(name: string, category: string, price: number, recipeId: number | null, counterProductId: number | null, addonId: number | null = null, variantLabel: string | null = null) {
    const id = `${name}::${category}`
    setCart((prev) => {
      const existing = prev.find((l) => l.id === id)
      if (existing) return prev.map((l) => (l.id === id ? { ...l, qty: l.qty + 1 } : l))
      return [...prev, { id, name, category, recipeId, counterProductId, addonId, variantLabel, price, qty: 1 }]
    })
  }

  function confirmAddonSelection() {
    if (!addonModalItem) return
    if (addonModalItem.includedChoice && !selectedIncludedChoice) return
    const baseName = selectedIncludedChoice ? `${addonModalItem.name} (${selectedIncludedChoice})` : addonModalItem.name
    addToCart(baseName, addonModalItem.productType || '', addonModalItem.flatPrice || 0, addonModalItem.recipeId, addonModalItem.id)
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

  function itemSizes(item: CatalogItem): { label: string; price: number }[] {
    if (item.pricingMode === 'variant') return item.variantPrices || []
    return [{ label: '', price: item.flatPrice || 0 }]
  }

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

  function confirmPlateBuilder(proteins: CatalogItem[], sides: CatalogItem[]) {
    const categoryLabel = plateBuilderMode === 'full' ? 'Full Plate' : plateBuilderMode === 'custom' ? 'Custom Plate' : 'Individual Item'
    if (plateBuilderMode === 'individual') {
      if (!selectedIndividualPick) return
      const item = [...proteins, ...sides].find((i) => i.id === selectedIndividualPick.id)
      if (!item) return
      const name = selectedIndividualPick.variantLabel ? `${item.name} (${selectedIndividualPick.variantLabel})` : item.name
      addToCart(name, categoryLabel, selectedIndividualPick.price, item.recipeId, item.id, null, selectedIndividualPick.variantLabel || null)
    } else {
      for (const [itemId, pick] of selectedProteinPicks) {
        const item = proteins.find((i) => i.id === itemId)
        if (!item) continue
        const name = pick.variantLabel ? `${item.name} (${pick.variantLabel})` : item.name
        addToCart(name, categoryLabel, pick.price, item.recipeId, item.id, null, pick.variantLabel || null)
      }
      for (const [itemId, pick] of selectedSidePicks) {
        const item = sides.find((i) => i.id === itemId)
        if (!item) continue
        const name = pick.variantLabel ? `${item.name} (${pick.variantLabel})` : item.name
        addToCart(name, categoryLabel, pick.price, item.recipeId, item.id, null, pick.variantLabel || null)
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

  const subtotalCents = cart.reduce((sum, l) => sum + lineSubtotalCents(l.price, l.qty), 0)
  const taxCents = cart.reduce((sum, l) => sum + lineTaxCents(l.price, l.qty), 0)
  const total = (subtotalCents + taxCents) / 100

  async function placeOrder() {
    if (cart.length === 0 || !customerName.trim()) return
    setPlaceOrderState('placing')
    setPlaceOrderMessage('Starting checkout…')
    try {
      const payload = {
        items: cart.map((l) => ({
          mealName: l.name, category: l.category, quantity: l.qty,
          recipeId: l.recipeId, counterProductId: l.counterProductId, addonId: l.addonId, variantLabel: l.variantLabel,
        })),
        customerName: customerName.trim(),
        customerPhone: customerPhone.trim() || undefined,
      }
      const res = await axios.post(`${apiUrl()}/api/public/counter-checkout`, payload)
      window.location.href = res.data.data.checkoutUrl
    } catch (err: any) {
      console.error('Error starting takeout checkout:', err)
      setPlaceOrderState('error')
      setPlaceOrderMessage(err.response?.data?.error || 'Something went wrong starting checkout. Please try again.')
    }
  }

  if (paidTicket) {
    return (
      <div className="min-h-screen flex items-center justify-center p-6" style={{ background: '#CE711B' }}>
        <div className="w-full max-w-[380px] bg-[#FBF5EA] text-center rounded-[20px] px-7 py-9 border border-[#DDC9A8]">
          <div className="w-14 h-14 mx-auto mb-3.5 rounded-full flex items-center justify-center border border-[#3E7A4C]" style={{ background: '#EAF3EA' }}>
            <svg width="26" height="26" viewBox="0 0 24 24" fill="none"><path d="M5 13l4 4L19 7" stroke="#3E7A4C" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </div>
          <p className="font-black text-3xl mb-1.5 text-[#2C4359]">Order #{paidTicket}</p>
          <p className="font-bold text-lg mb-1 uppercase text-[#3B2A1E]">Order placed!</p>
          <p className="text-[#6B5842] font-medium text-sm">Thanks — we'll have it ready for pickup. Just give us your order number at the counter.</p>
        </div>
      </div>
    )
  }

  if (loading) {
    return <div className="min-h-screen flex items-center justify-center" style={{ background: '#CE711B' }}><p className="text-lg font-extrabold text-white">Loading menu…</p></div>
  }
  if (loadError) {
    return <div className="min-h-screen flex items-center justify-center p-6" style={{ background: '#CE711B' }}><p className="text-lg font-extrabold text-white text-center">{loadError}</p></div>
  }

  const sectionItems = items.filter((i) => i.section === activeSection)
  const visibleHotCase = sectionItems.filter((i) => i.daypart === 'all' || i.daypart === activeDaypart)
  const plateProteins = visibleHotCase.filter((i) => i.plateRole === 'protein')
  const plateSides = visibleHotCase.filter((i) => i.plateRole === 'side')
  const wholeDishHotCase = visibleHotCase.filter((i) => !i.plateRole)

  const cartItemCount = cart.reduce((sum, l) => sum + l.qty, 0)

  return (
    <div className="min-h-screen" style={{ background: '#CE711B' }}>
      <div className="max-w-[420px] mx-auto min-h-screen relative" style={{ background: '#EFE3D0' }}>
        <div className="pb-[180px]">
          {/* Header, matching the weekly-menu page's identity */}
          <div className="px-5 pt-1.5 pb-2.5 rounded-b-[18px]" style={{ background: '#FBF5EA' }}>
            <div className="flex items-center justify-between mb-1.5">
              <img src="/preview/new-logo.png" alt="Fit For Sure" className="h-10 w-auto" />
              <div className="text-right py-0.5">
                <p className="font-semibold text-base leading-tight text-[#3B2A1E]">Order Takeout</p>
                <p className="text-[11px] text-[#6B5842] font-medium mt-0.5">BP Gas Station, Land O&apos; Lakes</p>
              </div>
            </div>
            <div className="flex gap-1.5 overflow-x-auto justify-center pb-0.5">
              {['High protein', 'Seed oil free', 'Tampa made'].map((tag) => (
                <span key={tag} className="flex-shrink-0 bg-[#FBF5EA] border-[1.5px] border-[#3D5A78] text-[#3B2A1E] font-semibold text-[11px] px-3 py-1.5 rounded-full whitespace-nowrap">{tag}</span>
              ))}
            </div>
          </div>

          <div className="px-4 pt-4">
            <div className="bg-[#FBF5EA] border-[1.5px] border-[#DDC9A8] rounded-xl px-3.5 py-2.5 text-xs text-[#6B5842] font-medium">
              Tap items below to build your order, then pay securely at checkout. We'll have it ready for pickup.
            </div>
          </div>

          {wasCancelled && (
            <div className="mx-4 mt-3 px-3.5 py-2.5 bg-[#F7E8E6] text-[#B3443C] text-xs font-semibold rounded-xl text-center">Checkout was cancelled — your cart is still here, feel free to try again.</div>
          )}

          <div className="px-4 pt-4 flex gap-1.5">
            {SECTIONS.map((s) => {
              const [first, ...rest] = s.label.split(' — ')
              return (
                <button
                  key={s.key}
                  onClick={() => { setActiveSection(s.key); setExpandedId(null) }}
                  className={`flex-1 font-semibold text-xs leading-tight px-2 py-2.5 rounded-2xl text-center border-[1.5px] ${activeSection === s.key ? 'bg-[#3D5A78] border-[#3D5A78] text-white' : 'bg-[#FBF5EA] border-[#DDC9A8] text-[#6B5842]'}`}
                >
                  <span className="block">{first}</span>
                  {rest.length > 0 && <span className="block">{rest.join(' — ')}</span>}
                </button>
              )
            })}
          </div>
          {activeSection === 'hot_case' && (
            <div className="px-4 pt-2 flex gap-2">
              {(['breakfast', 'lunch'] as const).map((dp) => (
                <button
                  key={dp}
                  onClick={() => setActiveDaypart(dp)}
                  className={`flex-1 text-sm font-semibold py-2.5 rounded-full border-[1.5px] border-[#3D5A78] ${activeDaypart === dp ? 'bg-[#3D5A78] text-white' : 'text-[#3D5A78]'}`}
                >
                  {dp === 'breakfast' ? 'Breakfast' : 'Lunch'}
                </button>
              ))}
            </div>
          )}

          <div className="px-4 pt-4">
            {activeSection === 'hot_case' ? (
              <>
                {(plateProteins.length > 0 || plateSides.length > 0) && (
                  <div className="flex flex-col gap-2.5 mb-4">
                    {(['full', 'custom', 'individual'] as const).map((mode) => (
                      <button
                        key={mode}
                        onClick={() => setPlateBuilderMode(mode)}
                        className="rounded-2xl border-[1.5px] border-[#3D5A78] bg-[#FBF5EA] px-4 py-3.5 text-left"
                      >
                        <p className="font-bold text-[#3D5A78]">{mode === 'full' ? 'Full Plate' : mode === 'custom' ? 'Custom Plate' : 'Individual Item'}</p>
                        <p className="text-xs font-medium text-[#9C8C77] mt-0.5">
                          {mode === 'full' ? '1 protein + 3 sides' : mode === 'custom' ? 'Pick anything, any amount' : 'One item alone'}
                        </p>
                      </button>
                    ))}
                  </div>
                )}
                <div className="flex flex-col gap-2.5">
                  {wholeDishHotCase.length === 0 && plateProteins.length === 0 && plateSides.length === 0 && <p className="text-sm italic text-[#9C8C77] text-center py-4">No {activeDaypart} items on the Hot Case right now.</p>}
                  {wholeDishHotCase.map((item) => {
                    const soldOut = item.stockOnHand === 0
                    if (item.pricingMode === 'flat') {
                      return (
                        <button
                          key={item.id}
                          disabled={soldOut}
                          onClick={() => (addons.length > 0 || item.includedChoice) ? setAddonModalItem(item) : addToCart(item.name, item.productType || '', item.flatPrice || 0, item.recipeId, item.id)}
                          className={`bg-[#FBF5EA] border-[1.5px] rounded-2xl px-4 py-3.5 flex items-center justify-between gap-3 text-left ${soldOut ? 'border-[#DDC9A8] opacity-50' : 'border-[#DDC9A8]'}`}
                        >
                          <p className="font-medium text-[15px] text-[#3B2A1E]">{item.name}</p>
                          {soldOut ? <p className="font-bold text-[#B3443C] text-sm flex-shrink-0">Sold out</p> : <p className="font-bold text-[#3D5A78] flex-shrink-0">{money(item.flatPrice || 0)}</p>}
                        </button>
                      )
                    }
                    if (item.pricingMode === 'variant') {
                      const variants = item.variantPrices || []
                      return (
                        <button key={item.id} disabled={soldOut} onClick={() => setVariantModalItem(item)} className={`bg-[#FBF5EA] border-[1.5px] border-[#DDC9A8] rounded-2xl px-4 py-3.5 flex items-center justify-between gap-3 text-left ${soldOut ? 'opacity-50' : ''}`}>
                          <p className="font-medium text-[15px] text-[#3B2A1E]">{item.name}</p>
                          {soldOut ? <p className="font-bold text-[#B3443C] text-sm flex-shrink-0">Sold out</p> : <p className="font-bold text-[#3D5A78] flex-shrink-0">from {money(Math.min(...variants.map((v) => v.price)))}</p>}
                        </button>
                      )
                    }
                    const isOpen = expandedId === item.id
                    const prices = item.formatPrices || {}
                    return (
                      <div key={item.id} onClick={() => setExpandedId(isOpen ? null : item.id)} className={`bg-[#FBF5EA] border-[1.5px] rounded-2xl px-4 py-3.5 cursor-pointer ${isOpen ? 'border-[#3D5A78]' : 'border-[#DDC9A8]'}`}>
                        <div className="flex items-center justify-between gap-3">
                          <p className="font-medium text-[15px] text-[#3B2A1E]">{item.name}</p>
                          <p className="font-bold text-[#3D5A78] flex-shrink-0">from {money(Math.min(...Object.values(prices)))}</p>
                        </div>
                        {isOpen && (
                          <div className="grid grid-cols-3 gap-1.5 mt-3 pt-3 border-t border-[#DDC9A8]">
                            {Object.entries(prices).map(([cat, price]) => (
                              <button
                                key={cat}
                                onClick={(e) => { e.stopPropagation(); addToCart(item.name, cat, price, item.recipeId, item.id) }}
                                className="border-[1.5px] border-[#DDC9A8] text-[#3D5A78] font-semibold text-xs px-2 py-2 rounded-lg text-center"
                              >
                                <span className="block">{cat}</span>
                                <span className="block text-[10px] opacity-85">{money(price)}</span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              </>
            ) : (
              <div className="flex flex-col gap-4">
                {Array.from(new Set(sectionItems.map((i) => i.productType).filter((c): c is string => !!c))).sort().map((cat) => {
                  const catItems = sectionItems.filter((i) => i.productType === cat)
                  return (
                    <div key={cat}>
                      <h3 className="text-[11px] font-bold uppercase tracking-wide text-[#9C8C77] mb-2">{cat}</h3>
                      <div className="flex flex-col gap-2.5">
                        {catItems.map((item) => {
                          const soldOut = item.stockOnHand === 0
                          if (item.pricingMode !== 'variant') {
                            return (
                              <button
                                key={item.id}
                                disabled={soldOut}
                                onClick={() => addToCart(item.name, item.productType || cat, item.flatPrice || 0, item.recipeId, item.id)}
                                className={`bg-[#FBF5EA] border-[1.5px] border-[#DDC9A8] rounded-2xl px-4 py-3.5 flex items-center justify-between gap-3 text-left ${soldOut ? 'opacity-50' : ''}`}
                              >
                                <p className="font-medium text-[15px] text-[#3B2A1E]">{item.name}</p>
                                {soldOut ? <p className="font-bold text-[#B3443C] text-sm flex-shrink-0">Sold out</p> : <p className="font-bold text-[#3D5A78] flex-shrink-0">{money(item.flatPrice || 0)}</p>}
                              </button>
                            )
                          }
                          const variants = item.variantPrices || []
                          return (
                            <button key={item.id} disabled={soldOut} onClick={() => setVariantModalItem(item)} className={`bg-[#FBF5EA] border-[1.5px] border-[#DDC9A8] rounded-2xl px-4 py-3.5 flex items-center justify-between gap-3 text-left ${soldOut ? 'opacity-50' : ''}`}>
                              <p className="font-medium text-[15px] text-[#3B2A1E]">{item.name}</p>
                              {soldOut ? <p className="font-bold text-[#B3443C] text-sm flex-shrink-0">Sold out</p> : <p className="font-bold text-[#3D5A78] flex-shrink-0">from {money(Math.min(...variants.map((v) => v.price)))}</p>}
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>

          {/* Your info card, matching the weekly-menu page's info-card */}
          <div className="mx-4 mt-5 bg-[#FBF5EA] border-[1.5px] border-[#DDC9A8] rounded-[18px] p-4">
            <p className="font-semibold text-[13px] uppercase tracking-wide text-[#3B2A1E] mb-2.5">Your Info</p>
            <div className="mb-2.5">
              <label className="block text-[11px] text-[#9C8C77] font-semibold uppercase tracking-wide mb-1">Name</label>
              <input
                value={customerName}
                onChange={(e) => setCustomerName(e.target.value)}
                disabled={placeOrderState === 'placing'}
                placeholder="Full name"
                className="w-full rounded-[10px] border-[1.5px] border-[#DDC9A8] bg-[#EFE3D0] px-3 py-2.5 text-base font-medium text-[#3B2A1E] disabled:opacity-60"
              />
            </div>
            <div>
              <label className="block text-[11px] text-[#9C8C77] font-semibold uppercase tracking-wide mb-1">Phone (optional)</label>
              <input
                value={customerPhone}
                onChange={(e) => setCustomerPhone(e.target.value)}
                disabled={placeOrderState === 'placing'}
                placeholder="(813) 555-0123"
                className="w-full rounded-[10px] border-[1.5px] border-[#DDC9A8] bg-[#EFE3D0] px-3 py-2.5 text-base font-medium text-[#3B2A1E] disabled:opacity-60"
              />
            </div>
          </div>
        </div>

        {/* Sticky order bar, matching the weekly-menu page's order-bar */}
        <div
          className="fixed bottom-0 left-1/2 -translate-x-1/2 w-full max-w-[420px] bg-[#FBF5EA] border-t-[1.5px] border-[#DDC9A8] rounded-t-[18px] px-[18px] pt-2.5"
          style={{ boxShadow: '0 -6px 20px rgba(59,42,30,0.10)', paddingBottom: 'calc(0.75rem + env(safe-area-inset-bottom))' }}
        >
          <button onClick={() => setCartReviewOpen((o) => !o)} className="w-full flex items-center justify-between mb-1.5">
            <span className="text-[11.5px] font-semibold uppercase tracking-wide text-[#9C8C77]">
              {cartItemCount} item{cartItemCount === 1 ? '' : 's'} <span className={`inline-block ml-1 transition-transform ${cartReviewOpen ? 'rotate-180' : ''}`}>▾</span>
            </span>
            <span className="font-semibold text-xl text-[#3B2A1E]">{money(total)}</span>
          </button>
          {cartReviewOpen && (
            <div className="max-h-[200px] overflow-y-auto mb-2 border-t border-[#DDC9A8] pt-1.5">
              {cart.length === 0 ? (
                <p className="text-[11.5px] text-[#9C8C77] text-center py-2.5">Tap items above to start your order</p>
              ) : cart.map((l) => (
                <div key={l.id} className="flex justify-between items-start gap-2 py-2 border-b border-[#DDC9A8] last:border-0">
                  <div className="min-w-0">
                    <p className="text-xs font-semibold text-[#3B2A1E] truncate">{l.name}</p>
                    <div className="flex items-center gap-2 mt-1">
                      <button onClick={() => changeQty(l.id, -1)} className="w-6 h-6 rounded-full bg-[#EFE3D0] border border-[#DDC9A8] text-[#3D5A78] font-bold text-xs flex items-center justify-center">–</button>
                      <span className="text-xs font-bold text-[#3B2A1E] tabular-nums w-4 text-center">{l.qty}</span>
                      <button onClick={() => changeQty(l.id, 1)} className="w-6 h-6 rounded-full bg-[#EFE3D0] border border-[#DDC9A8] text-[#3D5A78] font-bold text-xs flex items-center justify-center">+</button>
                    </div>
                  </div>
                  <p className="text-xs font-semibold text-[#3D5A78] whitespace-nowrap">{money(l.price * l.qty)}</p>
                </div>
              ))}
            </div>
          )}
          <button
            onClick={placeOrder}
            disabled={cart.length === 0 || !customerName.trim() || placeOrderState === 'placing'}
            className="w-full py-2.5 rounded-full border-none bg-[#E3922E] disabled:bg-[#9C8C77] text-white text-[14.5px] font-medium uppercase tracking-wide"
          >
            {placeOrderState === 'placing' ? 'Starting checkout…' : cart.length === 0 ? 'Add items to order' : !customerName.trim() ? 'Enter your name to continue' : `Pay ${money(total)} & submit order`}
          </button>
          <p className="text-center text-[11px] text-[#9C8C77] font-medium mt-1.5">You'll pay securely via Stripe, then pick up at the counter.</p>
          {placeOrderState === 'error' && <p className="text-center text-[11.5px] text-[#B3443C] font-semibold mt-1.5">{placeOrderMessage}</p>}
        </div>
      </div>

      {variantModalItem && (
        <div className="fixed inset-0 bg-[#4B2B1D]/60 flex items-center justify-center z-10" onClick={() => setVariantModalItem(null)}>
          <div className="bg-[#FFF8EF] text-[#4B2B1D] rounded-3xl p-5 sm:p-8 w-[94vw] max-w-[480px] max-h-[88vh] overflow-y-auto border border-[#E4C9A1]" onClick={(e) => e.stopPropagation()}>
            <p className="font-extrabold text-xl mb-5">{variantModalItem.name}</p>
            <div className="flex flex-col gap-2.5">
              {(variantModalItem.variantPrices || []).map((v) => (
                <button
                  key={v.label}
                  onClick={() => {
                    addToCart(`${variantModalItem.name} (${v.label})`, variantModalItem.productType || '', v.price, variantModalItem.recipeId, variantModalItem.id, null, v.label)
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
          <div className="bg-[#FFF8EF] text-[#4B2B1D] rounded-3xl p-5 sm:p-8 w-[94vw] max-w-[1100px] max-h-[90vh] overflow-y-auto border border-[#E4C9A1]" onClick={(e) => e.stopPropagation()}>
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
        const sideCountValid = plateBuilderMode === 'full' ? selectedSidePicks.size === 3 : true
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
            <div className="bg-[#FFF8EF] text-[#4B2B1D] rounded-3xl p-5 sm:p-8 w-[94vw] max-w-[1200px] max-h-[90vh] overflow-y-auto border border-[#E4C9A1]" onClick={(e) => e.stopPropagation()}>
              <p className="font-extrabold text-2xl mb-1">{plateBuilderMode === 'full' ? 'Full Plate' : plateBuilderMode === 'custom' ? 'Custom Plate' : 'Individual Item'}</p>
              <p className="text-sm font-semibold text-[#9A7E6F] mb-5">
                {plateBuilderMode === 'full' ? 'Pick 1 protein and exactly 3 sides' : plateBuilderMode === 'custom' ? 'Pick anything you want, any amount' : 'Pick one item'}
              </p>

              {plateBuilderMode === 'individual' ? (
                <>
                  <p className="text-xs font-bold uppercase tracking-wide text-[#9A7E6F] mb-2.5">Proteins</p>
                  <div className="grid gap-3 mb-5" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))' }}>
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
                  <div className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))' }}>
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
                  <div className="grid gap-3 mb-5" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))' }}>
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
                  <div className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))' }}>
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
    </div>
  )
}
