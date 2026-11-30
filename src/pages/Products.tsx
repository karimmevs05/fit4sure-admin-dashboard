import { useState, useEffect, useCallback, useMemo } from 'react'
import axios from 'axios'
import { Package, Plus, X, Check, Tag } from 'lucide-react'
import { RecipePicker } from '../components/RecipePicker'
import type { PickerRecipe } from '../components/RecipePicker'
import { LabelDataForm } from '../components/LabelDataForm'

// Cross-catalog product view. A product is a real, declared thing built
// from one or more recipes at real gram amounts (see
// migrations/create_products_and_product_recipes.sql) -- built the same
// way the Custom Plate Builder on Menu Planner builds a plate (same
// RecipePicker: search, category pills, "+" to add, live running cost),
// then named and priced once the combo is settled. Ingredient cost is
// computed from real recipe_ingredients + inventory pricing (see the
// Recipes page); packaging/branding cost has no existing data source, so
// it's entered here. Order stats are real where they exist (only for a
// product built from exactly one recipe, which can still carry its
// pre-existing order history), but they're commentary on the product, not
// what defines it.

type Recipe = {
  recipe_id: number
  name: string
  category: string
  cost_per_pound_cents?: number
  suggested_serving_g?: string | number | null
  main_ingredient_store?: string | null
}

type ProductComponent = { recipeId: number; recipeName: string; grams: number }

type Product = {
  type: 'dish' | 'grab_go' | 'addon'
  productId?: number
  counterProductId?: number
  addonId?: number
  name: string
  category?: string
  section?: string
  priceCents: number
  ingredientCostCents: number | null
  packagingCostCents: number | null
  marginCents: number | null
  marginPct: number | null
  orderCount: number
  unitsSold: number
  revenueCents: number
  components?: ProductComponent[]
}

const GRAMS_PER_POUND = 453.592

function apiUrl() {
  return import.meta.env.VITE_API_BASE_URL
}
function authConfig() {
  return { headers: { Authorization: `Bearer ${localStorage.getItem('token')}` } }
}
function money(cents: number | null) {
  if (cents == null) return '—'
  return `$${(cents / 100).toFixed(2)}`
}

export default function ProductsPage() {
  const [dishProducts, setDishProducts] = useState<Product[]>([])
  const [grabGoProducts, setGrabGoProducts] = useState<Product[]>([])
  const [addonProducts, setAddonProducts] = useState<Product[]>([])
  const [recipes, setRecipes] = useState<Recipe[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [showAdd, setShowAdd] = useState(false)
  const [labelTarget, setLabelTarget] = useState<{ recipeId: number; category: string } | null>(null)

  const load = useCallback(async () => {
    try {
      const [productsRes, recipesRes] = await Promise.all([
        axios.get(`${apiUrl()}/api/admin/product-catalog`, authConfig()),
        axios.get(`${apiUrl()}/api/admin/recipes`, authConfig()),
      ])
      setDishProducts(productsRes.data.data.dishProducts)
      setGrabGoProducts(productsRes.data.data.grabGoProducts)
      setAddonProducts(productsRes.data.data.addonProducts || [])
      const rows: Recipe[] = recipesRes.data.data || recipesRes.data || []
      setRecipes(rows.filter((r: any) => r.category !== 'prepared_meal'))
    } catch (err) {
      console.error('Error loading product catalog:', err)
      setError('Failed to load product catalog')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { load() }, [load])

  async function updatePackagingCost(product: Product, dollars: string) {
    const cents = Math.round(parseFloat(dollars || '0') * 100)
    if (Number.isNaN(cents) || cents < 0) return
    if (product.type === 'dish') {
      const prev = dishProducts
      setDishProducts(dishProducts.map((p) => (p.productId === product.productId ? { ...p, packagingCostCents: cents } : p)))
      try {
        await axios.put(`${apiUrl()}/api/admin/product-catalog/${product.productId}`, { packagingCostCents: cents }, authConfig())
        load() // margin recalculates server-side, refresh for consistency
      } catch (err) {
        console.error('Error updating packaging cost:', err)
        setDishProducts(prev)
      }
    } else {
      const prev = grabGoProducts
      setGrabGoProducts(grabGoProducts.map((p) => (p.counterProductId === product.counterProductId ? { ...p, packagingCostCents: cents } : p)))
      try {
        await axios.put(`${apiUrl()}/api/admin/product-catalog/counter/${product.counterProductId}/packaging-cost`, { packagingCostCents: cents }, authConfig())
        load()
      } catch (err) {
        console.error('Error updating packaging cost:', err)
        setGrabGoProducts(prev)
      }
    }
  }

  async function createProduct(form: { name: string; priceCents: number; packagingCostCents: number | null; items: { recipeId: number; grams: number }[] }) {
    try {
      await axios.post(`${apiUrl()}/api/admin/product-catalog`, form, authConfig())
      setShowAdd(false)
      await load()
    } catch (err: any) {
      console.error('Error creating product:', err)
      setError(err.response?.data?.error || 'Failed to create product')
    }
  }

  async function retireProduct(product: Product) {
    if (product.productId == null) return
    const prev = dishProducts
    setDishProducts(dishProducts.filter((p) => p.productId !== product.productId))
    try {
      await axios.put(`${apiUrl()}/api/admin/product-catalog/${product.productId}`, { active: false }, authConfig())
    } catch (err) {
      console.error('Error retiring product:', err)
      setDishProducts(prev)
    }
  }

  if (loading) {
    return (
      <div className="p-8">
        <p className="text-lg font-extrabold text-[#4B2B1D]">Loading products...</p>
      </div>
    )
  }

  return (
    <div className="p-8 max-w-7xl mx-auto">
      <div className="flex items-center gap-3 mb-2">
        <Package className="h-7 w-7 text-[#2E527F]" />
        <h1 className="text-2xl font-extrabold text-[#4B2B1D]">Products</h1>
      </div>
      <p className="text-sm text-[#6B4E3D] mb-8 max-w-3xl">
        Real products, not an orders report — built from one or more recipes at real gram amounts, the same way
        the Custom Plate Builder builds a plate, with real ingredient cost, margin, and order history once it has
        any. Packaging/branding cost is entered here — nothing in the system derives it automatically.
      </p>

      {error && (
        <div className="rounded-2xl border border-[#D62F3D] bg-[#FFF4F5] p-4 mb-6 text-sm font-bold text-[#D62F3D]">
          {error}
        </div>
      )}

      {labelTarget && (
        <LabelDataForm recipeId={labelTarget.recipeId} category={labelTarget.category} onClose={() => setLabelTarget(null)} />
      )}

      <section className="mb-10">
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-lg font-extrabold text-[#4B2B1D]">Meal-Prep &amp; Hot Case Products</h2>
          <button
            onClick={() => setShowAdd(!showAdd)}
            className="flex items-center gap-1.5 rounded-xl bg-[#2E527F] text-white text-sm font-bold px-3 py-1.5"
          >
            <Plus className="h-4 w-4" /> Build a product
          </button>
        </div>

        {showAdd && (
          <ProductBuilder
            recipes={recipes}
            onCancel={() => setShowAdd(false)}
            onSave={createProduct}
          />
        )}

        {dishProducts.length === 0 ? (
          <p className="text-sm text-[#9A7E6F] italic">No products yet — build one above.</p>
        ) : (
          <ProductTable products={dishProducts} onPackagingCost={updatePackagingCost} onRetire={retireProduct} onLabel={setLabelTarget} />
        )}
      </section>

      <section className="mb-10">
        <h2 className="text-lg font-extrabold text-[#4B2B1D] mb-3">Grab &amp; Go — Flat-Priced Items</h2>
        {grabGoProducts.length === 0 ? (
          <p className="text-sm text-[#9A7E6F] italic">No flat-priced Grab &amp; Go items yet.</p>
        ) : (
          <ProductTable products={grabGoProducts} onPackagingCost={updatePackagingCost} />
        )}
      </section>

      <section>
        <h2 className="text-lg font-extrabold text-[#4B2B1D] mb-1">Add-Ons</h2>
        <p className="text-sm text-[#6B4E3D] mb-3 max-w-2xl">
          Sold alongside a Hot Case item at the POS, not standalone — real revenue/tax in their own right, so tracked here too.
        </p>
        {addonProducts.length === 0 ? (
          <p className="text-sm text-[#9A7E6F] italic">No add-ons yet.</p>
        ) : (
          <ProductTable products={addonProducts} onPackagingCost={updatePackagingCost} />
        )}
      </section>
    </div>
  )
}

// Same shell and interaction as PlateCostSimulator's Custom Plate Builder:
// pick one or more recipes via the shared RecipePicker (search, category
// pills, "+" to add, each added item shown with an editable gram amount),
// watch combined cost/macros update live, then name it, set its sell
// price (defaulting to the computed ingredient cost) and packaging cost,
// and save -- no separate modal, no multi-step wizard.
function ProductBuilder({
  recipes, onCancel, onSave,
}: {
  recipes: Recipe[]
  onCancel: () => void
  onSave: (form: { name: string; priceCents: number; packagingCostCents: number | null; items: { recipeId: number; grams: number }[] }) => void
}) {
  const [items, setItems] = useState<{ recipe: Recipe; grams: string }[]>([])
  const [addOpen, setAddOpen] = useState(true)
  const [name, setName] = useState('')
  const [priceOverride, setPriceOverride] = useState('')
  const [packagingCost, setPackagingCost] = useState('')

  const pickerRecipes: PickerRecipe[] = recipes.map((r) => ({
    recipe_id: r.recipe_id,
    name: r.name,
    category: r.category,
    costPerPoundCents: r.cost_per_pound_cents ?? 0,
    suggestedServingG: r.suggested_serving_g != null ? parseFloat(String(r.suggested_serving_g)) : null,
    supplierName: r.main_ingredient_store ?? null,
  }))
  const itemIds = new Set(items.map((i) => i.recipe.recipe_id))

  const addRecipe = (picked: PickerRecipe) => {
    const recipe = recipes.find((r) => r.recipe_id === picked.recipe_id)
    if (!recipe || itemIds.has(recipe.recipe_id)) return
    const grams = picked.suggestedServingG && picked.suggestedServingG > 0 ? String(picked.suggestedServingG) : String(GRAMS_PER_POUND)
    setItems((prev) => [...prev, { recipe, grams }])
  }
  const updateGrams = (recipeId: number, grams: string) => {
    setItems((prev) => prev.map((i) => (i.recipe.recipe_id === recipeId ? { ...i, grams } : i)))
  }
  const removeItem = (recipeId: number) => {
    setItems((prev) => prev.filter((i) => i.recipe.recipe_id !== recipeId))
  }

  const totalCostCents = useMemo(
    () => items.reduce((sum, i) => {
      const grams = parseFloat(i.grams) || 0
      return sum + (i.recipe.cost_per_pound_cents ?? 0) * (grams / GRAMS_PER_POUND)
    }, 0),
    [items]
  )
  const autoName = items.map((i) => i.recipe.name).join(' + ').slice(0, 120)

  function submit() {
    if (items.length === 0 || !name.trim()) return
    const priceCents = priceOverride.trim() ? Math.round(parseFloat(priceOverride) * 100) : Math.round(totalCostCents)
    const packagingCostCents = packagingCost.trim() ? Math.round(parseFloat(packagingCost) * 100) : null
    onSave({
      name: name.trim(),
      priceCents,
      packagingCostCents,
      items: items.map((i) => ({ recipeId: i.recipe.recipe_id, grams: parseFloat(i.grams) || 0 })),
    })
  }

  return (
    <div className="rounded-2xl border border-[#2E527F] bg-[rgba(251,247,240,0.9)] p-5 mb-4">
      <p className="mb-1 text-[10px] font-bold uppercase tracking-wide text-[#9A7E6F]">Recipes</p>
      <button
        onClick={() => setAddOpen((v) => !v)}
        className="w-full flex items-center justify-between gap-1 rounded-lg border border-dashed border-[#2E527F] px-3 py-1.5 text-xs font-bold text-[#2E527F] hover:bg-[#EAF0F7] transition"
      >
        <span className="flex items-center gap-1">
          <Plus className="h-3.5 w-3.5" /> Add recipe
        </span>
        {items.length > 0 && !addOpen && (
          <span className="font-medium text-[#755B4C] normal-case truncate max-w-[60%]">{autoName}</span>
        )}
      </button>
      {addOpen && (
        <div className="mt-1.5">
          <RecipePicker
            recipes={pickerRecipes}
            excludeIds={new Set()}
            onAdd={addRecipe}
            selectedAmounts={new Map(items.map((i) => [i.recipe.recipe_id, i.grams]))}
            onUpdateAmount={updateGrams}
            onRemoveSelected={removeItem}
          />
        </div>
      )}

      <div className="flex items-center justify-between pt-3 mt-3 border-t border-[#E4D8C9]">
        <p className="text-xs text-[#2E527F]">{items.length} recipe{items.length === 1 ? '' : 's'}</p>
        <p className="text-sm font-extrabold text-[#16A34A]">Ingredient cost: {money(Math.round(totalCostCents))}</p>
      </div>

      <div className="flex flex-wrap items-end gap-4 pt-3 mt-3 border-t border-[#E4D8C9]">
        <div className="flex-1 min-w-[200px]">
          <label className="block text-xs font-bold text-[#6B4E3D] mb-1">Product name</label>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={autoName || 'e.g. Fried Chicken Burrito'}
            className="w-full border border-[#B9A88F] rounded-lg px-3 py-2 text-sm font-semibold"
          />
        </div>
        <div>
          <label className="block text-xs font-bold text-[#6B4E3D] mb-1">Price</label>
          <input
            type="number" min="0" step="0.01"
            value={priceOverride}
            onChange={(e) => setPriceOverride(e.target.value)}
            placeholder={(totalCostCents / 100).toFixed(2)}
            className="w-24 border border-[#B9A88F] rounded-lg px-3 py-2 text-sm font-semibold"
          />
        </div>
        <div>
          <label className="block text-xs font-bold text-[#6B4E3D] mb-1">Packaging cost</label>
          <input
            type="number" min="0" step="0.01"
            value={packagingCost}
            onChange={(e) => setPackagingCost(e.target.value)}
            placeholder="0.00"
            className="w-24 border border-[#B9A88F] rounded-lg px-3 py-2 text-sm font-semibold"
          />
        </div>
        <button
          onClick={submit}
          disabled={items.length === 0 || !name.trim()}
          className="flex items-center gap-1.5 rounded-xl bg-[#16A34A] disabled:bg-[#B9A88F] text-white text-sm font-bold px-4 py-2"
        >
          <Check className="h-4 w-4" /> Create product
        </button>
        <button onClick={onCancel} className="rounded-xl text-[#9A7E6F] text-sm font-bold px-2 py-2 flex items-center gap-1">
          <X className="h-4 w-4" /> Cancel
        </button>
      </div>
    </div>
  )
}

function ProductTable({
  products, onPackagingCost, onRetire, onLabel,
}: {
  products: Product[]
  onPackagingCost: (product: Product, dollars: string) => void
  onRetire?: (product: Product) => void
  onLabel?: (target: { recipeId: number; category: string }) => void
}) {
  return (
    <div className="rounded-2xl border border-[#E4C9A1] overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="bg-[#F7F1E6] text-left text-[11px] font-extrabold uppercase tracking-wide text-[#9A7E6F]">
            <th className="px-4 py-2.5">Name</th>
            <th className="px-4 py-2.5 text-right">Price</th>
            <th className="px-4 py-2.5 text-right">Ingredient Cost</th>
            <th className="px-4 py-2.5 text-right">Packaging Cost</th>
            <th className="px-4 py-2.5 text-right">Margin</th>
            <th className="px-4 py-2.5 text-right">Orders</th>
            <th className="px-4 py-2.5 text-right">Units Sold</th>
            <th className="px-4 py-2.5 text-right">Revenue</th>
            {(onRetire || onLabel) && <th className="px-4 py-2.5"></th>}
          </tr>
        </thead>
        <tbody>
          {products.map((p, idx) => (
            <tr key={`${p.type}-${p.productId ?? p.counterProductId ?? p.name}`} className={`bg-white ${idx > 0 ? 'border-t border-[#E4C9A1]' : ''}`}>
              <td className="px-4 py-2.5 font-bold text-[#4B2B1D] whitespace-nowrap">
                {p.name}
                {p.components && p.components.length > 0 && (
                  <p className="text-[11px] font-medium text-[#9A7E6F] normal-case">
                    {p.components.map((c) => `${c.recipeName} (${Math.round(c.grams)}g)`).join(' + ')}
                  </p>
                )}
              </td>
              <td className="px-4 py-2.5 text-right font-semibold tabular-nums">{money(p.priceCents)}</td>
              <td className="px-4 py-2.5 text-right tabular-nums text-[#6B4E3D]">{money(p.ingredientCostCents)}</td>
              <td className="px-4 py-2.5 text-right">
                {p.type === 'addon' ? (
                  <span className="text-[#9A7E6F]">—</span>
                ) : (
                  <input
                    type="number" min="0" step="0.01"
                    defaultValue={((p.packagingCostCents || 0) / 100).toFixed(2)}
                    onBlur={(e) => onPackagingCost(p, e.target.value)}
                    className="w-20 text-right border border-[#B9A88F] rounded-lg px-2 py-1 text-xs font-semibold tabular-nums"
                  />
                )}
              </td>
              <td className={`px-4 py-2.5 text-right font-bold tabular-nums ${p.marginCents != null && p.marginCents < 0 ? 'text-[#D62F3D]' : 'text-[#2F7A4D]'}`}>
                {p.marginCents == null ? '—' : `${money(p.marginCents)} (${p.marginPct}%)`}
              </td>
              <td className="px-4 py-2.5 text-right tabular-nums text-[#6B4E3D]">{p.orderCount}</td>
              <td className="px-4 py-2.5 text-right tabular-nums text-[#6B4E3D]">{p.unitsSold}</td>
              <td className="px-4 py-2.5 text-right font-semibold tabular-nums">{money(p.revenueCents)}</td>
              {(onRetire || onLabel) && (
                <td className="px-4 py-2.5 text-right whitespace-nowrap">
                  <div className="flex items-center justify-end gap-1.5">
                    {onLabel && p.components?.length === 1 && (
                      <button
                        onClick={() => onLabel({ recipeId: p.components![0].recipeId, category: p.name })}
                        className="flex items-center gap-1 text-xs font-bold rounded-lg px-3 py-1.5 bg-[#F3E9D8] text-[#6B4E3D]"
                      >
                        <Tag className="h-3.5 w-3.5" /> Label
                      </button>
                    )}
                    {onRetire && (
                      <button
                        onClick={() => onRetire(p)}
                        className="text-xs font-bold rounded-lg px-3 py-1.5 bg-[#FFF4F5] text-[#D62F3D] whitespace-nowrap"
                      >
                        Retire
                      </button>
                    )}
                  </div>
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
