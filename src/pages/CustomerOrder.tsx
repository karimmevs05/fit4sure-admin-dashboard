import { useState, useEffect, useCallback } from 'react'
import { useSearchParams } from 'react-router-dom'
import axios from 'axios'

// Real, unauthenticated customer takeout ordering page -- the flyer's QR
// code (Build Your Plate / Food / Drinks) lands here. Deliberately not the
// same page as the admin counter POS (Pos.tsx): no Stripe Terminal reader,
// no cash option, no staff-only Inventory tab -- payment is a real Stripe
// Checkout redirect, and every price is re-verified server-side
// (publicCounterOrdering.js) since this request has no admin trust behind
// it. Pulls the exact same live catalog the counter POS does (GET
// /api/public/counter-catalog, backed by the same getLiveCatalog() the
// admin route uses), so a customer never sees a different menu or price
// than what's actually on the counter.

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
  tagline: string | null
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

type TopTab = 'food' | 'drinks' | 'cart'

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
  const [activeTab, setActiveTab] = useState<TopTab>('food')
  const [activeDaypart, setActiveDaypart] = useState<'breakfast' | 'lunch'>('lunch')
  const [expandedId, setExpandedId] = useState<number | null>(null)
  const [addons, setAddons] = useState<Addon[]>([])
  const [addonModalItem, setAddonModalItem] = useState<CatalogItem | null>(null)
  const [selectedAddonIds, setSelectedAddonIds] = useState<Set<number>>(new Set())
  const [selectedIncludedChoice, setSelectedIncludedChoice] = useState<string | null>(null)
  const [buildPlateOpen, setBuildPlateOpen] = useState(false)
  const [sidesSnacksOpen, setSidesSnacksOpen] = useState(false)
  const [plateBuilderMode, setPlateBuilderMode] = useState<PlateBuilderMode>('full')
  const [selectedProteinPicks, setSelectedProteinPicks] = useState<Map<number, { variantLabel: string; price: number }>>(new Map())
  const [selectedSidePicks, setSelectedSidePicks] = useState<Map<number, { variantLabel: string; price: number }>>(new Map())
  const [selectedIndividualPick, setSelectedIndividualPick] = useState<{ id: number; variantLabel: string; price: number } | null>(null)
  const [cart, setCart] = useState<CartLine[]>([])
  const [customerName, setCustomerName] = useState('')
  const [customerPhone, setCustomerPhone] = useState('')
  const [placeOrderState, setPlaceOrderState] = useState<PlaceOrderState>('idle')
  const [placeOrderMessage, setPlaceOrderMessage] = useState('')
  const [justAddedId, setJustAddedId] = useState<number | null>(null)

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

  // Fonts loaded here, not in index.html, since this is the only page in
  // the app that uses them -- the rest of the admin dashboard keeps its
  // default system font stack.
  useEffect(() => {
    const link = document.createElement('link')
    link.rel = 'stylesheet'
    link.href = 'https://fonts.googleapis.com/css2?family=Bebas+Neue&family=DM+Sans:wght@400;500;600;700;800&display=swap'
    document.head.appendChild(link)
    return () => { document.head.removeChild(link) }
  }, [])

  function addToCart(name: string, category: string, price: number, recipeId: number | null, counterProductId: number | null, addonId: number | null = null, variantLabel: string | null = null) {
    const id = `${name}::${category}`
    setCart((prev) => {
      const existing = prev.find((l) => l.id === id)
      if (existing) return prev.map((l) => (l.id === id ? { ...l, qty: l.qty + 1 } : l))
      return [...prev, { id, name, category, recipeId, counterProductId, addonId, variantLabel, price, qty: 1 }]
    })
  }

  function closeFlatPersonalize() {
    setAddonModalItem(null)
    setSelectedAddonIds(new Set())
    setSelectedIncludedChoice(null)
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
    closeFlatPersonalize()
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

  function resetPlateBuilderPicks() {
    setSelectedProteinPicks(new Map())
    setSelectedSidePicks(new Map())
    setSelectedIndividualPick(null)
  }

  function closePlateBuilder() {
    setBuildPlateOpen(false)
    setPlateBuilderMode('full')
    resetPlateBuilderPicks()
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
      <div className="min-h-screen flex items-center justify-center p-6" style={{ background: '#fd8a01', fontFamily: "'DM Sans', sans-serif" }}>
        <div className="w-full max-w-[380px] bg-[#FBF5EA] text-center rounded-[20px] px-7 py-9 border border-[#DDC9A8]">
          <div className="w-14 h-14 mx-auto mb-3.5 rounded-full flex items-center justify-center border border-[#3E7A4C]" style={{ background: '#EAF3EA' }}>
            <svg width="26" height="26" viewBox="0 0 24 24" fill="none"><path d="M5 13l4 4L19 7" stroke="#3E7A4C" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </div>
          <p style={{ fontFamily: "'Bebas Neue', sans-serif" }} className="font-black text-[32px] tracking-wide mb-1.5 text-[#0c3f69]">Order #{paidTicket}</p>
          <p className="font-bold text-lg mb-1 uppercase text-[#3B2A1E]">Order placed!</p>
          <p className="text-[#6B5842] font-medium text-sm">Thanks — we'll have it ready for pickup. Just give us your order number at the counter.</p>
        </div>
      </div>
    )
  }

  if (loading) {
    return <div className="min-h-screen flex items-center justify-center" style={{ background: '#fd8a01', fontFamily: "'DM Sans', sans-serif" }}><p className="text-lg font-extrabold text-white">Loading menu…</p></div>
  }
  if (loadError) {
    return <div className="min-h-screen flex items-center justify-center p-6" style={{ background: '#fd8a01', fontFamily: "'DM Sans', sans-serif" }}><p className="text-lg font-extrabold text-white text-center">{loadError}</p></div>
  }

  const visibleItems = items.filter((i) => i.daypart === 'all' || i.daypart === activeDaypart)
  const plateProteins = visibleItems.filter((i) => i.plateRole === 'protein')
  const plateSides = visibleItems.filter((i) => i.plateRole === 'side')
  // Flat-priced rows with no price set yet (e.g. a "Drinks" or "Healthy
  // Shots" category placeholder created in admin before it had real SKUs)
  // are not real, sellable items -- never let a customer add a $0 line to
  // a real paid order.
  // Snack-type items ("Crispy hashbrown", "Mediterranean Dips") are pulled
  // out of the flat list and shown instead inside the Sides & Snacks group
  // below, grouped with the plate-builder's side items -- the same side
  // items Build Your Own Plate uses, now also buyable a la carte, one tap
  // each.
  const SNACK_PRODUCT_TYPES = ['Snacks', 'Dips']
  const snackItems = visibleItems.filter((i) => !i.plateRole && i.productType != null && SNACK_PRODUCT_TYPES.includes(i.productType) && !(i.pricingMode === 'flat' && (i.flatPrice ?? 0) <= 0))
  const sidesAndSnacksItems = [...plateSides, ...snackItems]
  // "Italian Meatballs & Pasta" is the same dish as the Build Your Own
  // Plate protein "Italian Meatballs in Red Sauce" (both recipe_id 168),
  // just listed as a separate pre-made combo -- hidden here since it's
  // redundant with picking that protein + a pasta side.
  const HIDDEN_REDUNDANT_NAMES = ['Italian Meatballs & Pasta']
  const wholeDishItems = visibleItems.filter((i) => !i.plateRole && !(i.productType != null && SNACK_PRODUCT_TYPES.includes(i.productType)) && !HIDDEN_REDUNDANT_NAMES.includes(i.name) && !(i.pricingMode === 'flat' && (i.flatPrice ?? 0) <= 0))

  const cheapestProtein = plateProteins.length > 0 ? Math.min(...plateProteins.flatMap((p) => itemSizes(p).map((s) => s.price))) : 0
  const cheapestSide = plateSides.length > 0 ? Math.min(...plateSides.flatMap((s) => itemSizes(s).map((sz) => sz.price))) : 0
  const buildPlateFromPrice = cheapestProtein + cheapestSide * 3
  const sidesSnacksFromPrice = sidesAndSnacksItems.length > 0 ? Math.min(...sidesAndSnacksItems.flatMap((i) => itemSizes(i).map((s) => s.price))) : 0

  const cartItemCount = cart.reduce((sum, l) => sum + l.qty, 0)

  function needsPersonalization(item: CatalogItem) {
    if (item.pricingMode === 'format') return true
    if (item.pricingMode === 'variant') return true
    if (item.pricingMode === 'flat' && (item.includedChoice || addons.length > 0)) return true
    return false
  }

  function renderPlateBuilderRow(item: CatalogItem, isPicked: (variantLabel: string) => boolean, onPick: (variantLabel: string, price: number) => void, disabledWhole: boolean) {
    const soldOut = item.stockOnHand === 0
    const sizes = itemSizes(item)
    return (
      <div key={item.id} className={`rounded-xl border-2 border-[#365988] px-3.5 py-3 ${(soldOut || disabledWhole) ? 'opacity-45' : ''}`}>
        <p style={{ fontFamily: "'Bebas Neue', sans-serif" }} className="font-bold text-[20px] tracking-wide text-[#0c3f69] mb-2">{item.name}{soldOut ? ' (Sold out)' : ''}</p>
        <div className="flex gap-2 flex-wrap">
          {sizes.map((size) => {
            const picked = isPicked(size.label)
            return (
              <button
                key={size.label || 'default'}
                disabled={soldOut || disabledWhole}
                onClick={() => onPick(size.label, size.price)}
                className={`flex-1 min-w-[110px] rounded-lg border-2 border-[#365988] px-3 py-2.5 text-sm font-bold ${picked ? 'bg-[#3f5978] text-white' : 'bg-[#c5daec] text-[#0c3f69]'}`}
              >
                {size.label ? `${size.label} ${money(size.price)}` : money(size.price)}
              </button>
            )
          })}
        </div>
      </div>
    )
  }

  // Sides & Snacks: unlike the plate builder's pick-then-confirm flow, each
  // size here adds straight to the cart on tap (a la carte, one at a time)
  // -- the same catalog rows Build Your Own Plate uses for its sides, now
  // also directly purchasable on their own.
  function renderDirectAddRow(item: CatalogItem) {
    const soldOut = item.stockOnHand === 0
    const sizes = itemSizes(item)
    const justAdded = justAddedId === item.id
    return (
      <div key={item.id} className={`rounded-xl border-2 px-3.5 py-3 transition-colors ${justAdded ? 'border-[#3E7A4C] bg-[#DCEFE0]' : 'border-[#365988]'} ${soldOut ? 'opacity-45' : ''}`}>
        <p style={{ fontFamily: "'Bebas Neue', sans-serif" }} className={`font-bold text-[20px] tracking-wide ${item.tagline ? 'mb-0.5' : 'mb-2'} ${justAdded ? 'text-[#3E7A4C]' : 'text-[#0c3f69]'}`}>{item.name}{soldOut ? ' (Sold out)' : ''}</p>
        {item.tagline && <p className="text-xs font-medium text-[#6B5842] mb-2">{item.tagline}</p>}
        <div className="flex gap-2 flex-wrap">
          {sizes.map((size) => (
            <button
              key={size.label || 'default'}
              disabled={soldOut}
              onClick={() => {
                addToCart(size.label ? `${item.name} (${size.label})` : item.name, item.productType || '', size.price, item.recipeId, item.id, null, size.label || null)
                setJustAddedId(item.id)
                setTimeout(() => setJustAddedId((cur) => (cur === item.id ? null : cur)), 650)
              }}
              className="flex-1 min-w-[110px] rounded-lg border-2 border-[#365988] bg-[#c5daec] text-[#0c3f69] px-3 py-2.5 text-sm font-bold active:scale-[0.97] transition-transform"
            >
              {size.label ? `${size.label} ${money(size.price)}` : money(size.price)}
            </button>
          ))}
        </div>
      </div>
    )
  }

  const plateSideCountValid = plateBuilderMode === 'full' ? selectedSidePicks.size === 3 : true
  const plateProteinValid = plateBuilderMode === 'full' ? selectedProteinPicks.size === 1 : true
  const plateBuilderValid =
    plateBuilderMode === 'individual'
      ? selectedIndividualPick != null
      : plateBuilderMode === 'custom'
        ? selectedProteinPicks.size + selectedSidePicks.size >= 1
        : plateProteinValid && plateSideCountValid
  const plateBuilderTotal =
    plateBuilderMode === 'individual'
      ? selectedIndividualPick?.price || 0
      : [...selectedProteinPicks.values(), ...selectedSidePicks.values()].reduce((sum, p) => sum + p.price, 0)

  return (
    <div className="min-h-screen" style={{ background: '#fd8a01', fontFamily: "'DM Sans', sans-serif" }}>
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
                <span key={tag} className="flex-shrink-0 bg-[#FBF5EA] border-[1.5px] border-[#365988] text-[#3B2A1E] font-semibold text-[11px] px-3 py-1.5 rounded-full whitespace-nowrap">{tag}</span>
              ))}
            </div>
          </div>

          {wasCancelled && (
            <div className="mx-4 mt-3 px-3.5 py-2.5 bg-[#F7E8E6] text-[#B3443C] text-xs font-semibold rounded-xl text-center">Checkout was cancelled — your cart is still here, feel free to try again.</div>
          )}

          {/* Your info card -- sits above the Food/Drinks/Cart tabs, matching the Canva reference's layout */}
          <div className="mx-4 mt-3 bg-[#FBF5EA] border-[1.5px] border-[#DDC9A8] rounded-[18px] p-4">
            <p className="font-semibold text-[20px] uppercase tracking-wide text-[#3e5a77] mb-2.5">Your Info</p>
            <div className="mb-2.5">
              <label className="block text-[15px] text-[#3d2c22] font-semibold uppercase tracking-wide mb-1">Name</label>
              <input
                value={customerName}
                onChange={(e) => setCustomerName(e.target.value)}
                disabled={placeOrderState === 'placing'}
                placeholder="Full name"
                className="w-full rounded-[10px] border-[1.5px] border-[#365988] bg-[#c5daec] px-3 py-2.5 text-[20px] font-medium text-[#3e5a77] disabled:opacity-60"
              />
            </div>
            <div>
              <label className="block text-[15px] text-[#3d2c22] font-semibold uppercase tracking-wide mb-1">Phone (optional)</label>
              <input
                value={customerPhone}
                onChange={(e) => setCustomerPhone(e.target.value)}
                disabled={placeOrderState === 'placing'}
                placeholder="(813) 555-0123"
                className="w-full rounded-[10px] border-[1.5px] border-[#365988] bg-[#c5daec] px-3 py-2.5 text-[20px] font-medium text-[#3e5a77] disabled:opacity-60"
              />
            </div>
          </div>

          <div className="px-4 pt-4 flex gap-1.5">
            {([
              { key: 'food' as const, label: 'Food' },
              { key: 'drinks' as const, label: 'Drinks' },
              { key: 'cart' as const, label: `Cart${cartItemCount > 0 ? ` (${cartItemCount})` : ''}` },
            ]).map((t) => (
              <button
                key={t.key}
                onClick={() => setActiveTab(t.key)}
                className={`flex-1 font-semibold text-[18px] px-2 py-2.5 rounded-full text-center border-[1.5px] border-[#365988] active:scale-[0.97] transition-transform ${activeTab === t.key ? 'bg-[#3f5978] text-white' : 'bg-[#FBF5EA] text-[#3e5a77]'}`}
              >
                {t.label}
              </button>
            ))}
          </div>

          {activeTab === 'food' && (
            <div className="px-4 pt-2 flex gap-2">
              {(['breakfast', 'lunch'] as const).map((dp) => (
                <button
                  key={dp}
                  onClick={() => setActiveDaypart(dp)}
                  className={`flex-1 text-[18px] font-semibold py-2.5 rounded-full border-[1.5px] border-[#365988] active:scale-[0.97] transition-transform ${activeDaypart === dp ? 'bg-[#3f5978] text-white' : 'text-[#3e5a77]'}`}
                >
                  {dp === 'breakfast' ? 'Breakfast' : 'Lunch'}
                </button>
              ))}
            </div>
          )}

          <div className="px-4 pt-4">
            {activeTab === 'food' && (
              <div className="flex flex-col gap-2.5">
                {(plateProteins.length > 0 || plateSides.length > 0) && (
                  <div>
                    <button
                      onClick={() => (buildPlateOpen ? closePlateBuilder() : (setBuildPlateOpen(true), setPlateBuilderMode('full'), resetPlateBuilderPicks()))}
                      className={`w-full rounded-full border-2 border-[#365988] px-5 py-4 text-center active:scale-[0.97] transition-transform ${buildPlateOpen ? 'bg-[#3f5978]' : 'bg-[#c5daec]'}`}
                    >
                      <span style={{ fontFamily: "'Bebas Neue', sans-serif" }} className={`block font-extrabold uppercase tracking-wide text-[22px] leading-tight ${buildPlateOpen ? 'text-white' : 'text-[#0c3f69]'}`}>Build Your Own Plate</span>
                      <span className={`block font-bold text-sm mt-0.5 ${buildPlateOpen ? 'text-white' : 'text-[#0c3f69]'}`}>From {money(buildPlateFromPrice)}</span>
                    </button>

                    {buildPlateOpen && (
                      <div className="mt-2.5 bg-[#FBF5EA] border-[1.5px] border-[#365988] rounded-2xl p-3.5">
                        <div className="flex gap-1.5 mb-3.5">
                          {(['full', 'custom', 'individual'] as const).map((mode) => (
                            <button
                              key={mode}
                              onClick={() => { setPlateBuilderMode(mode); resetPlateBuilderPicks() }}
                              className={`flex-1 text-xs font-semibold py-2 rounded-full border-[1.5px] border-[#365988] ${plateBuilderMode === mode ? 'bg-[#3f5978] text-white' : 'text-[#3e5a77]'}`}
                            >
                              {mode === 'full' ? 'Full Plate' : mode === 'custom' ? 'Custom' : 'Individual'}
                            </button>
                          ))}
                        </div>
                        <p className="text-xs font-semibold text-[#6B5842] mb-3">
                          {plateBuilderMode === 'full' ? 'Pick 1 protein and exactly 3 sides' : plateBuilderMode === 'custom' ? 'Pick anything you want, any amount' : 'Pick one item'}
                        </p>

                        {plateBuilderMode === 'individual' ? (
                          <>
                            <p className="text-[11px] font-bold uppercase tracking-wide text-[#3d2c22] mb-2">Proteins</p>
                            <div className="flex flex-col gap-2 mb-3.5">
                              {plateProteins.map((item) =>
                                renderPlateBuilderRow(
                                  item,
                                  (label) => selectedIndividualPick?.id === item.id && selectedIndividualPick?.variantLabel === label,
                                  (variantLabel, price) => setSelectedIndividualPick({ id: item.id, variantLabel, price }),
                                  false
                                )
                              )}
                            </div>
                            <p className="text-[11px] font-bold uppercase tracking-wide text-[#3d2c22] mb-2">Sides</p>
                            <div className="flex flex-col gap-2">
                              {plateSides.map((item) =>
                                renderPlateBuilderRow(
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
                            <p className="text-[11px] font-bold uppercase tracking-wide text-[#3d2c22] mb-2">
                              {plateBuilderMode === 'full' ? 'Choice of protein' : `Proteins (${selectedProteinPicks.size} picked, optional)`}
                            </p>
                            <div className="flex flex-col gap-2 mb-3.5">
                              {plateProteins.map((item) =>
                                renderPlateBuilderRow(
                                  item,
                                  (label) => selectedProteinPicks.get(item.id)?.variantLabel === label,
                                  (variantLabel, price) => pickProtein(item.id, variantLabel, price),
                                  false
                                )
                              )}
                            </div>
                            <p className="text-[11px] font-bold uppercase tracking-wide text-[#3d2c22] mb-2">
                              {plateBuilderMode === 'full' ? `Sides (${selectedSidePicks.size}/3)` : `Sides (${selectedSidePicks.size} picked)`}
                            </p>
                            <div className="flex flex-col gap-2">
                              {plateSides.map((item) => {
                                const atFullLimit = plateBuilderMode === 'full' && selectedSidePicks.size >= 3 && !selectedSidePicks.has(item.id)
                                return renderPlateBuilderRow(
                                  item,
                                  (label) => selectedSidePicks.get(item.id)?.variantLabel === label,
                                  (variantLabel, price) => pickSide(item.id, variantLabel, price),
                                  atFullLimit
                                )
                              })}
                            </div>
                          </>
                        )}

                        <div style={{ fontFamily: "'Bebas Neue', sans-serif" }} className="flex items-center justify-between mt-3.5 mb-2 text-[22px] tracking-wide font-bold text-[#0c3f69]">
                          <span>Total</span><span>{money(plateBuilderTotal)}</span>
                        </div>
                        <button
                          onClick={() => confirmPlateBuilder(plateProteins, plateSides)}
                          disabled={!plateBuilderValid}
                          className="w-full rounded-full bg-[#fd8a01] disabled:bg-[#B9A88F] text-white font-bold text-base py-3 uppercase"
                        >
                          Add to order
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {sidesAndSnacksItems.length > 0 && (
                  <div>
                    <button
                      onClick={() => setSidesSnacksOpen((o) => !o)}
                      className={`w-full rounded-full border-2 border-[#365988] px-5 py-4 text-center active:scale-[0.97] transition-transform ${sidesSnacksOpen ? 'bg-[#3f5978]' : 'bg-[#c5daec]'}`}
                    >
                      <span style={{ fontFamily: "'Bebas Neue', sans-serif" }} className={`block font-extrabold uppercase tracking-wide text-[22px] leading-tight ${sidesSnacksOpen ? 'text-white' : 'text-[#0c3f69]'}`}>Sides & Snacks</span>
                      <span className={`block font-bold text-sm mt-0.5 ${sidesSnacksOpen ? 'text-white' : 'text-[#0c3f69]'}`}>From {money(sidesSnacksFromPrice)}</span>
                    </button>

                    {sidesSnacksOpen && (
                      <div className="mt-2.5 bg-[#FBF5EA] border-[1.5px] border-[#365988] rounded-2xl p-3.5">
                        <p className="text-xs font-semibold text-[#6B5842] mb-3">Tap a size to add it to your order.</p>
                        <div className="flex flex-col gap-2">
                          {sidesAndSnacksItems.map((item) => renderDirectAddRow(item))}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {wholeDishItems.length === 0 && plateProteins.length === 0 && plateSides.length === 0 && <p className="text-sm italic text-[#3d2c22] text-center py-4">No {activeDaypart} items right now.</p>}

                {wholeDishItems.map((item) => {
                  const soldOut = item.stockOnHand === 0
                  const personalize = needsPersonalization(item)
                  const isFormatOpen = item.pricingMode === 'format' && expandedId === item.id
                  const isVariantOpen = item.pricingMode === 'variant' && expandedId === item.id
                  const isFlatOpen = item.pricingMode === 'flat' && addonModalItem?.id === item.id

                  const priceLabel = soldOut
                    ? 'Sold out'
                    : item.pricingMode === 'format'
                      ? `From ${money(Math.min(...Object.values(item.formatPrices || {})))}`
                      : item.pricingMode === 'variant'
                        ? `From ${money(Math.min(...(item.variantPrices || []).map((v) => v.price)))}`
                        : money(item.flatPrice || 0)

                  return (
                    <div key={item.id}>
                      <button
                        disabled={soldOut}
                        onClick={() => {
                          if (soldOut) return
                          if (!personalize) {
                            addToCart(item.name, item.productType || '', item.flatPrice || 0, item.recipeId, item.id)
                            setJustAddedId(item.id)
                            setTimeout(() => setJustAddedId((cur) => (cur === item.id ? null : cur)), 650)
                            return
                          }
                          if (item.pricingMode === 'flat') {
                            if (isFlatOpen) closeFlatPersonalize()
                            else { setAddonModalItem(item); setSelectedAddonIds(new Set()); setSelectedIncludedChoice(null) }
                          } else {
                            setExpandedId(expandedId === item.id ? null : item.id)
                          }
                        }}
                        className={`w-full rounded-full border-2 px-5 py-4 text-center transition-colors active:scale-[0.97] ${justAddedId === item.id ? 'bg-[#DCEFE0] border-[#3E7A4C]' : (isFormatOpen || isVariantOpen || isFlatOpen) ? 'bg-[#3f5978] border-[#365988]' : 'bg-[#c5daec] border-[#365988]'} ${soldOut ? 'opacity-50' : ''}`}
                      >
                        <span style={{ fontFamily: "'Bebas Neue', sans-serif" }} className={`block font-extrabold uppercase tracking-wide text-[22px] leading-tight ${justAddedId === item.id ? 'text-[#3E7A4C]' : (isFormatOpen || isVariantOpen || isFlatOpen) ? 'text-white' : 'text-[#0c3f69]'}`}>{item.name}</span>
                        <span className={`block font-bold text-sm mt-0.5 ${justAddedId === item.id ? 'text-[#3E7A4C]' : soldOut ? 'text-[#B3443C]' : (isFormatOpen || isVariantOpen || isFlatOpen) ? 'text-white' : 'text-[#0c3f69]'}`}>{justAddedId === item.id ? 'Added ✓' : priceLabel}</span>
                        {item.tagline && (
                          <span className={`block text-xs font-medium mt-0.5 ${(isFormatOpen || isVariantOpen || isFlatOpen) && justAddedId !== item.id ? 'text-white/80' : 'text-[#6B5842]'}`}>{item.tagline}</span>
                        )}
                      </button>

                      {isFormatOpen && (
                        <div className="mt-2.5 bg-[#FBF5EA] border-[1.5px] border-[#365988] rounded-2xl p-3.5">
                          <div className="grid grid-cols-3 gap-1.5">
                            {Object.entries(item.formatPrices || {}).map(([cat, price]) => (
                              <button
                                key={cat}
                                onClick={() => { addToCart(item.name, cat, price, item.recipeId, item.id); setExpandedId(null) }}
                                className="border-[1.5px] border-[#365988] bg-[#c5daec] text-[#0c3f69] font-semibold text-xs px-2 py-2 rounded-lg text-center"
                              >
                                <span className="block">{cat}</span>
                                <span className="block text-[10px] opacity-85">{money(price)}</span>
                              </button>
                            ))}
                          </div>
                        </div>
                      )}

                      {isVariantOpen && (
                        <div className="mt-2.5 bg-[#FBF5EA] border-[1.5px] border-[#365988] rounded-2xl p-3.5">
                          <div className="flex flex-col gap-2">
                            {(item.variantPrices || []).map((v) => (
                              <button
                                key={v.label}
                                onClick={() => { addToCart(`${item.name} (${v.label})`, item.productType || '', v.price, item.recipeId, item.id, null, v.label); setExpandedId(null) }}
                                className="flex items-center justify-between rounded-xl border-2 border-[#365988] bg-[#c5daec] px-4 py-3 text-[#0c3f69] font-bold"
                              >
                                <span>{v.label}</span>
                                <span>{money(v.price)}</span>
                              </button>
                            ))}
                          </div>
                        </div>
                      )}

                      {isFlatOpen && (
                        <div className="mt-2.5 bg-[#FBF5EA] border-[1.5px] border-[#365988] rounded-2xl p-3.5">
                          {item.includedChoice && (
                            <div className="mb-3">
                              <p className="text-[11px] font-bold uppercase tracking-wide text-[#3d2c22] mb-2">
                                Choice of {item.includedChoice.groupName.toLowerCase()} — included
                              </p>
                              <div className="flex flex-col gap-2">
                                {item.includedChoice.options.map((option) => {
                                  const selected = selectedIncludedChoice === option
                                  return (
                                    <button
                                      key={option}
                                      onClick={() => setSelectedIncludedChoice(option)}
                                      className={`flex items-center justify-between rounded-xl border-2 border-[#365988] px-4 py-3 font-semibold text-sm ${selected ? 'bg-[#3f5978] text-white' : 'bg-[#c5daec] text-[#0c3f69]'}`}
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
                            <div className="mb-3">
                              <p className="text-[11px] font-bold uppercase tracking-wide text-[#3d2c22] mb-2">Make it yours — add-ons</p>
                              <div className="flex flex-col gap-2">
                                {addons.map((addon) => {
                                  const selected = selectedAddonIds.has(addon.id)
                                  return (
                                    <button
                                      key={addon.id}
                                      onClick={() => toggleAddon(addon.id)}
                                      className={`flex items-center justify-between rounded-xl border-2 border-[#365988] px-4 py-3 font-semibold text-sm ${selected ? 'bg-[#3f5978] text-white' : 'bg-[#c5daec] text-[#0c3f69]'}`}
                                    >
                                      <span>{addon.name}</span>
                                      <span>+{money(addon.price)}</span>
                                    </button>
                                  )
                                })}
                              </div>
                            </div>
                          )}
                          {item.includedChoice && !selectedIncludedChoice && (
                            <p className="text-xs font-semibold text-[#B3443C] mb-2.5">Pick a {item.includedChoice.groupName.toLowerCase()} to continue.</p>
                          )}
                          <button
                            onClick={confirmAddonSelection}
                            disabled={!!item.includedChoice && !selectedIncludedChoice}
                            className="w-full rounded-full bg-[#fd8a01] disabled:bg-[#B9A88F] text-white font-bold text-base py-3 uppercase"
                          >
                            Add to order
                          </button>
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}

            {activeTab === 'drinks' && (
              <div className="text-center py-12">
                <p className="font-bold text-[#0c3f69]">Drinks are coming soon!</p>
                <p className="text-sm text-[#6B5842] font-medium mt-1.5">Ask at the counter for today's drink options.</p>
              </div>
            )}

            {activeTab === 'cart' && (
              <div className="flex flex-col gap-2.5">
                {cart.length === 0 ? (
                  <div className="text-center py-8">
                    <p className="text-sm italic text-[#3d2c22] mb-3">Your cart is empty.</p>
                    <button onClick={() => setActiveTab('food')} className="rounded-full border-2 border-[#365988] bg-[#c5daec] text-[#0c3f69] font-semibold text-sm px-5 py-2.5">Browse Food</button>
                  </div>
                ) : cart.map((l) => (
                  <div key={l.id} className="bg-[#FBF5EA] border-[1.5px] border-[#DDC9A8] rounded-2xl px-4 py-3.5 flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p className="font-medium text-[15px] text-[#3B2A1E] truncate">{l.name}</p>
                      <div className="flex items-center gap-2.5 mt-1.5">
                        <button onClick={() => changeQty(l.id, -1)} className="w-7 h-7 rounded-full bg-[#EFE3D0] border border-[#DDC9A8] text-[#0c3f69] font-bold text-sm flex items-center justify-center">–</button>
                        <span className="text-sm font-bold text-[#3B2A1E] tabular-nums w-4 text-center">{l.qty}</span>
                        <button onClick={() => changeQty(l.id, 1)} className="w-7 h-7 rounded-full bg-[#EFE3D0] border border-[#DDC9A8] text-[#0c3f69] font-bold text-sm flex items-center justify-center">+</button>
                      </div>
                    </div>
                    <p className="font-bold text-lg text-[#0c3f69] flex-shrink-0">{money(l.price * l.qty)}</p>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Sticky order bar, matching the weekly-menu page's order-bar */}
        <div
          className="fixed bottom-0 left-1/2 -translate-x-1/2 w-full max-w-[420px] bg-[#FBF5EA] border-t-[1.5px] border-[#DDC9A8] rounded-t-[18px] px-[18px] pt-2.5"
          style={{ boxShadow: '0 -6px 20px rgba(59,42,30,0.10)', paddingBottom: 'calc(0.75rem + env(safe-area-inset-bottom))' }}
        >
          <div className="w-full flex items-center justify-between mb-2">
            <span className="text-[20px] font-semibold uppercase tracking-wide text-[#3e5a77]">{cartItemCount} item{cartItemCount === 1 ? '' : 's'}</span>
            <span style={{ fontFamily: "'Bebas Neue', sans-serif" }} className="font-semibold text-[28px] tracking-wide text-[#0c3f69]">{money(total)}</span>
          </div>
          <button
            onClick={placeOrder}
            disabled={cart.length === 0 || !customerName.trim() || placeOrderState === 'placing'}
            style={{ fontFamily: "'Bebas Neue', sans-serif" }} className="w-full py-3 rounded-full border-none bg-[#fd8a01] disabled:bg-[#9C8C77] text-white text-[22px] font-bold uppercase tracking-wide active:scale-[0.98] transition-transform"
          >
            {placeOrderState === 'placing' ? 'Starting checkout…' : cart.length === 0 ? 'Add items to order' : !customerName.trim() ? 'Enter your name to continue' : `Pay ${money(total)} & submit order`}
          </button>
          <p className="text-center text-[13px] text-[#0c3f69] font-bold mt-1.5">You'll pay securely via Stripe, then pick up at the counter.</p>
          {placeOrderState === 'error' && <p className="text-center text-[11.5px] text-[#B3443C] font-semibold mt-1.5">{placeOrderMessage}</p>}
        </div>
      </div>
    </div>
  )
}
