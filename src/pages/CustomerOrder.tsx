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
      <div className="h-screen flex items-center justify-center bg-[#FBF7F0] text-[#4B2B1D] px-6">
        <div className="bg-[#FFF8EF] text-center rounded-3xl px-10 py-12 max-w-md border border-[#E4C9A1]">
          <div className="w-16 h-16 mx-auto mb-5 rounded-full bg-[#2F7A4D] flex items-center justify-center">
            <svg width="32" height="32" viewBox="0 0 24 24" fill="none"><path d="M5 13l4 4L19 7" stroke="#fff" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </div>
          <p className="font-black text-4xl mb-2 text-[#2E527F]">Order #{paidTicket}</p>
          <p className="font-bold text-xl mb-1">Thanks, your order is in!</p>
          <p className="text-[#6B4E3D] font-semibold">We'll have it ready for pickup at the counter — just give us your order number.</p>
        </div>
      </div>
    )
  }

  if (loading) {
    return <div className="h-screen flex items-center justify-center bg-[#FBF7F0]"><p className="text-lg font-extrabold text-[#4B2B1D]">Loading menu…</p></div>
  }
  if (loadError) {
    return <div className="h-screen flex items-center justify-center bg-[#FBF7F0]"><p className="text-lg font-extrabold text-[#D62F3D]">{loadError}</p></div>
  }

  const sectionItems = items.filter((i) => i.section === activeSection)
  const visibleHotCase = sectionItems.filter((i) => i.daypart === 'all' || i.daypart === activeDaypart)
  const plateProteins = visibleHotCase.filter((i) => i.plateRole === 'protein')
  const plateSides = visibleHotCase.filter((i) => i.plateRole === 'side')
  const wholeDishHotCase = visibleHotCase.filter((i) => !i.plateRole)

  return (
    <div className="min-h-screen flex flex-col bg-[#FBF7F0] text-[#4B2B1D] md:h-screen">
      <div className="flex items-center justify-between px-6 py-3 flex-shrink-0 border-b" style={{ background: 'rgba(233, 223, 208, 0.9)', borderColor: '#2E527F' }}>
        <img src="/preview/new-logo.png" alt="Fit For Sure" className="h-12 w-auto" />
        <span className="text-sm font-bold px-4 py-2 rounded-full text-[#6B4E3D] bg-[#F7F1E6]">Order ahead for pickup</span>
      </div>

      {wasCancelled && (
        <div className="px-6 py-2.5 bg-[#FBF2DE] text-[#B4831F] text-sm font-semibold text-center">Checkout was cancelled — your cart has been cleared, feel free to start again.</div>
      )}

      <div className="flex flex-col md:flex-row flex-1 min-h-0">
        <div className="flex-1 flex flex-col bg-[#FFF8EF] text-[#4B2B1D] min-w-0">
          <div className="flex items-center justify-between px-5 pt-4 gap-3 flex-wrap">
            <div className="flex gap-2 overflow-x-auto">
              {SECTIONS.map((s) => (
                <button
                  key={s.key}
                  onClick={() => { setActiveSection(s.key); setExpandedId(null) }}
                  className={`font-bold text-base px-6 py-3.5 rounded-t-xl whitespace-nowrap ${activeSection === s.key ? 'bg-[#2E527F] text-white' : 'bg-[#F7F1E6] text-[#6B4E3D] opacity-70'}`}
                >
                  {s.label}
                </button>
              ))}
            </div>
            {activeSection === 'hot_case' && (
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
            {activeSection === 'hot_case' ? (
              <>
                {(plateProteins.length > 0 || plateSides.length > 0) && (
                  <div className="flex gap-3.5 mb-5 flex-wrap">
                    {(['full', 'custom', 'individual'] as const).map((mode) => (
                      <button
                        key={mode}
                        onClick={() => setPlateBuilderMode(mode)}
                        className="rounded-2xl border-2 border-[#2E527F] bg-white px-6 py-5 text-left flex-1 min-w-[220px] max-w-[260px]"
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
                          onClick={() => (addons.length > 0 || item.includedChoice) ? setAddonModalItem(item) : addToCart(item.name, item.productType || '', item.flatPrice || 0, item.recipeId, item.id)}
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

        <div className="w-full md:w-[400px] flex-shrink-0 flex flex-col border-t md:border-t-0 md:border-l" style={{ background: 'rgba(233, 223, 208, 0.9)', borderColor: '#2E527F' }}>
          <div className="px-5 pt-4 pb-3.5 border-b border-[#B9A88F]">
            <p className="font-extrabold text-[#4B2B1D]">Your order</p>
          </div>
          <div className="flex-1 overflow-y-auto px-3.5 py-2 max-h-[40vh] md:max-h-none">
            {cart.length === 0 ? (
              <p className="text-center text-[#9A7E6F] text-sm font-semibold py-10 px-2.5">Tap items from the menu<br />to start your order</p>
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
                disabled={placeOrderState === 'placing'}
                placeholder="Your name"
                className="flex-1 min-w-0 rounded-xl border border-[#B9A88F] bg-white px-4 py-3 text-base font-semibold text-[#4B2B1D] disabled:opacity-60"
              />
              <input
                value={customerPhone}
                onChange={(e) => setCustomerPhone(e.target.value)}
                disabled={placeOrderState === 'placing'}
                placeholder="Phone (optional)"
                className="w-36 flex-shrink-0 rounded-xl border border-[#B9A88F] bg-white px-4 py-3 text-base font-semibold text-[#4B2B1D] disabled:opacity-60"
              />
            </div>
            <div className="flex justify-between text-base font-semibold text-[#6B4E3D] mb-1">
              <span>Subtotal</span>
              <span className="tabular-nums">{money(subtotalCents / 100)}</span>
            </div>
            <div className="flex justify-between text-base font-semibold text-[#6B4E3D] mb-3">
              <span>Tax (7%)</span>
              <span className="tabular-nums">{money(taxCents / 100)}</span>
            </div>
            <div className="flex justify-between items-baseline mb-4">
              <span className="text-[#6B4E3D] font-bold text-base">TOTAL</span>
              <span className="font-black text-4xl tabular-nums text-[#4B2B1D]">{money(total)}</span>
            </div>
            <button
              onClick={placeOrder}
              disabled={cart.length === 0 || !customerName.trim() || placeOrderState === 'placing'}
              className="w-full rounded-2xl bg-[#CE711B] disabled:bg-[#B9A88F] disabled:text-[#F7F1E6] text-white font-bold text-xl py-5"
            >
              {placeOrderState === 'placing' ? 'Starting checkout…' : cart.length === 0 ? 'Add items to order' : !customerName.trim() ? 'Enter your name to continue' : `Pay ${money(total)} & place order`}
            </button>
            {placeOrderState === 'error' && <p className="text-[#D62F3D] text-sm font-semibold mt-2.5">{placeOrderMessage}</p>}
            <button onClick={() => setCart([])} className="w-full text-[#9A7E6F] text-sm font-semibold mt-3 py-2">Clear order</button>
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
    </div>
  )
}
