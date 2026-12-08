import { useState, useEffect, useCallback, useRef } from 'react'
import axios from 'axios'
import { Store, Plus, X, Tag } from 'lucide-react'
import { LabelDataForm } from '../components/LabelDataForm'

// Staff-editable standing catalog for the storefront counter POS --
// separate from the rotating weekly_recipe_plan (see
// migrations/create_counter_products.sql on the backend). Three sections:
// Grab & Go Hot, Grab & Go Cold, and Hot Case. Hot Case items price off
// the real plate_formats prices (same as meal-prep); Grab & Go items carry
// one flat price. This is the page that feeds the counter POS screen.
//
// The core workflow this page exists for: pick a real recipe, turn it into
// a product (Hot Case = priced by plate format; Grab & Go can still link a
// recipe for future cost/nutrition tracking even though it's flat-priced),
// then mark it available/unavailable for the counter. Recipe search uses
// /api/admin/recipes/lightweight -- a plain id+name+category list with no
// per-recipe cost/macro computation, since the full /api/admin/recipes
// endpoint (recomputes real cost from ingredients for every recipe, every
// call) is far too slow to run just to populate a picker.
//
// Grab & Go items are grouped by product type (see
// migrations/create_product_types.sql) -- a real, staff-creatable thing
// (not free text) that can carry its own storage/shelf-life rule later.
// A product can also carry a portion size label and link to the FDA
// nutrition label system once it has a recipe.

type Recipe = { recipe_id: number; name: string; category: string | null }
type ProductType = { id: number; name: string; storage: string | null; default_shelf_life_days: number | null }

type Variant = { id?: number; label: string; priceCents: number }
type Addon = { id: number; name: string; price_cents: number; active: boolean }
type ChoiceGroup = { id: number; name: string; options: { id: number; label: string }[] }

type CounterProduct = {
  id: number
  name: string
  section: 'grab_go_hot' | 'grab_go_cold' | 'hot_case'
  product_type_id: number | null
  product_type_name: string | null
  portion_size_label: string | null
  recipe_id: number | null
  recipe_name: string | null
  pricing_mode: 'flat' | 'format' | 'variant'
  flat_price_cents: number | null
  variants: Variant[]
  included_choice_group_id: number | null
  daypart: 'breakfast' | 'lunch' | 'all'
  active: boolean
  sort_order: number
  tagline: string | null
}

const SECTIONS: { key: CounterProduct['section']; label: string }[] = [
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

export default function CounterProductsPage() {
  const [items, setItems] = useState<CounterProduct[]>([])
  const [recipes, setRecipes] = useState<Recipe[]>([])
  const [productTypes, setProductTypes] = useState<ProductType[]>([])
  const [addons, setAddons] = useState<Addon[]>([])
  const [choiceGroups, setChoiceGroups] = useState<ChoiceGroup[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [showAdd, setShowAdd] = useState<CounterProduct['section'] | null>(null)
  const [labelTarget, setLabelTarget] = useState<{ recipeId: number; category: string } | null>(null)

  const load = useCallback(async () => {
    try {
      const [productsRes, recipesRes, typesRes, addonsRes, choiceGroupsRes] = await Promise.all([
        axios.get(`${apiUrl()}/api/admin/counter-products`, authConfig()),
        axios.get(`${apiUrl()}/api/admin/recipes/lightweight`, authConfig()),
        axios.get(`${apiUrl()}/api/admin/counter-products/product-types`, authConfig()),
        axios.get(`${apiUrl()}/api/admin/counter-products/addons`, authConfig()),
        axios.get(`${apiUrl()}/api/admin/counter-products/choice-groups`, authConfig()),
      ])
      setItems(productsRes.data.data)
      setRecipes(recipesRes.data.data)
      setProductTypes(typesRes.data.data)
      setAddons(addonsRes.data.data)
      setChoiceGroups(choiceGroupsRes.data.data)
    } catch (err) {
      console.error('Error loading counter products:', err)
      setError('Failed to load counter products')
    } finally {
      setLoading(false)
    }
  }, [])

  async function setIncludedChoiceGroup(item: CounterProduct, groupId: number | null) {
    const prev = items
    setItems(items.map((i) => (i.id === item.id ? { ...i, included_choice_group_id: groupId } : i)))
    try {
      await axios.put(`${apiUrl()}/api/admin/counter-products/${item.id}`, { includedChoiceGroupId: groupId }, authConfig())
    } catch (err) {
      console.error('Error setting included choice group:', err)
      setItems(prev)
    }
  }

  async function createChoiceGroup(name: string, options: string[]) {
    try {
      const res = await axios.post(`${apiUrl()}/api/admin/counter-products/choice-groups`, { name, options }, authConfig())
      setChoiceGroups([...choiceGroups, res.data.data])
    } catch (err: any) {
      console.error('Error creating choice group:', err)
      setError(err.response?.data?.error || 'Failed to create choice group')
    }
  }

  async function toggleAddonActive(addon: Addon) {
    const prev = addons
    setAddons(addons.map((a) => (a.id === addon.id ? { ...a, active: !a.active } : a)))
    try {
      await axios.put(`${apiUrl()}/api/admin/counter-products/addons/${addon.id}`, { active: !addon.active }, authConfig())
    } catch (err) {
      console.error('Error toggling addon:', err)
      setAddons(prev)
    }
  }

  async function createAddon(name: string, priceCents: number) {
    try {
      const res = await axios.post(`${apiUrl()}/api/admin/counter-products/addons`, { name, priceCents }, authConfig())
      setAddons([...addons, res.data.data])
    } catch (err: any) {
      console.error('Error creating addon:', err)
      setError(err.response?.data?.error || 'Failed to create addon')
    }
  }

  useEffect(() => { load() }, [load])

  async function toggleActive(item: CounterProduct) {
    const prev = items
    setItems(items.map((i) => (i.id === item.id ? { ...i, active: !i.active } : i)))
    try {
      await axios.put(`${apiUrl()}/api/admin/counter-products/${item.id}`, { active: !item.active }, authConfig())
    } catch (err) {
      console.error('Error toggling counter product:', err)
      setItems(prev)
    }
  }

  async function updateDaypart(item: CounterProduct, daypart: CounterProduct['daypart']) {
    const prev = items
    setItems(items.map((i) => (i.id === item.id ? { ...i, daypart } : i)))
    try {
      await axios.put(`${apiUrl()}/api/admin/counter-products/${item.id}`, { daypart }, authConfig())
    } catch (err) {
      console.error('Error updating daypart:', err)
      setItems(prev)
    }
  }

  // Short, subtle selling-point line shown under the price on the public
  // /order page -- staff-written, optional. Saved on blur, not per
  // keystroke, same as the rest of this page's inline edits.
  async function updateTagline(item: CounterProduct, tagline: string) {
    const prev = items
    const trimmed = tagline.trim() || null
    if (trimmed === item.tagline) return
    setItems(items.map((i) => (i.id === item.id ? { ...i, tagline: trimmed } : i)))
    try {
      await axios.put(`${apiUrl()}/api/admin/counter-products/${item.id}`, { tagline: trimmed }, authConfig())
    } catch (err) {
      console.error('Error updating tagline:', err)
      setItems(prev)
    }
  }

  async function createItem(section: CounterProduct['section'], form: {
    name: string
    pricingMode: 'flat' | 'format' | 'variant'
    recipeId: number | null
    flatPriceCents: number | null
    variants: Variant[]
    daypart: CounterProduct['daypart']
    productTypeId: number | null
    newProductTypeName: string | null
    portionSizeLabel: string | null
  }) {
    try {
      let productTypeId = form.productTypeId
      if (form.newProductTypeName) {
        const typeRes = await axios.post(`${apiUrl()}/api/admin/counter-products/product-types`, { name: form.newProductTypeName }, authConfig())
        productTypeId = typeRes.data.data.id
      }
      await axios.post(`${apiUrl()}/api/admin/counter-products`, {
        name: form.name,
        section,
        pricingMode: form.pricingMode,
        recipeId: form.recipeId,
        flatPriceCents: form.flatPriceCents,
        variants: form.pricingMode === 'variant' ? form.variants : undefined,
        daypart: form.daypart,
        productTypeId,
        portionSizeLabel: form.portionSizeLabel,
      }, authConfig())
      // Re-fetch rather than append the raw POST response -- that response
      // has no joined recipe_name/product_type_name (only the GET routes
      // carry that join), so appending it directly would show "linked to
      // —" until the next full reload. Product types too, in case this
      // product just introduced a brand-new one.
      const [productsRes, typesRes] = await Promise.all([
        axios.get(`${apiUrl()}/api/admin/counter-products`, authConfig()),
        axios.get(`${apiUrl()}/api/admin/counter-products/product-types`, authConfig()),
      ])
      setItems(productsRes.data.data)
      setProductTypes(typesRes.data.data)
      setShowAdd(null)
    } catch (err: any) {
      console.error('Error creating counter product:', err)
      setError(err.response?.data?.error || 'Failed to create counter product')
    }
  }

  if (loading) {
    return (
      <div className="p-8">
        <p className="text-lg font-extrabold text-[#4B2B1D]">Loading counter products...</p>
      </div>
    )
  }

  return (
    <div className="p-8 max-w-5xl mx-auto">
      <div className="flex items-center gap-3 mb-2">
        <Store className="h-7 w-7 text-[#2E527F]" />
        <h1 className="text-2xl font-extrabold text-[#4B2B1D]">Counter Products</h1>
      </div>
      <p className="text-sm text-[#6B4E3D] mb-8 max-w-2xl">
        Turn a recipe into a sellable counter product, then mark it available or unavailable for the POS.
        Hot Case items price per plate format (Regular/Large/etc.); Grab &amp; Go items carry one flat price,
        a product type (Drink, Snack, etc.), an optional portion size, and can link a recipe for cost/nutrition
        tracking and a real printed label.
      </p>

      {error && (
        <div className="rounded-2xl border border-[#D62F3D] bg-[#FFF4F5] p-4 mb-6 text-sm font-bold text-[#D62F3D]">
          {error}
        </div>
      )}

      {labelTarget && (
        <LabelDataForm recipeId={labelTarget.recipeId} category={labelTarget.category} onClose={() => setLabelTarget(null)} />
      )}

      {SECTIONS.map((section) => {
        const sectionItems = items.filter((i) => i.section === section.key)
        return (
          <div key={section.key} className="mb-10">
            <div className="flex items-center justify-between mb-3">
              <h2 className="text-lg font-extrabold text-[#4B2B1D]">{section.label}</h2>
              <button
                onClick={() => setShowAdd(showAdd === section.key ? null : section.key)}
                className="flex items-center gap-1.5 rounded-xl bg-[#2E527F] text-white text-sm font-bold px-3 py-1.5"
              >
                <Plus className="h-4 w-4" /> Add product
              </button>
            </div>

            {showAdd === section.key && (
              <AddItemForm
                section={section.key}
                recipes={recipes}
                productTypes={productTypes}
                onCancel={() => setShowAdd(null)}
                onSave={(form) => createItem(section.key, form)}
              />
            )}

            {section.key === 'hot_case' ? (
              sectionItems.length === 0 ? (
                <p className="text-sm text-[#9A7E6F] italic">No products yet — add the real ones above.</p>
              ) : (
                <ItemList items={sectionItems} isHotCase onToggle={toggleActive} onDaypart={updateDaypart} onLabel={setLabelTarget} choiceGroups={choiceGroups} onIncludedChoiceGroup={setIncludedChoiceGroup} onTagline={updateTagline} />
              )
            ) : (
              productTypes.map((pt) => {
                const typeItems = sectionItems.filter((i) => i.product_type_id === pt.id)
                return (
                  <div key={pt.id} className="mb-4">
                    <h3 className="text-xs font-extrabold uppercase tracking-wide text-[#9A7E6F] mb-1.5">{pt.name}</h3>
                    {typeItems.length === 0 ? (
                      <p className="text-sm text-[#C9B49A] italic">No products yet</p>
                    ) : (
                      <ItemList items={typeItems} isHotCase={false} onToggle={toggleActive} onDaypart={updateDaypart} onLabel={setLabelTarget} choiceGroups={choiceGroups} onIncludedChoiceGroup={setIncludedChoiceGroup} onTagline={updateTagline} />
                    )}
                  </div>
                )
              })
            )}
          </div>
        )
      })}

      <AddonManager addons={addons} onToggle={toggleAddonActive} onCreate={createAddon} />
      <ChoiceGroupManager choiceGroups={choiceGroups} onCreate={createChoiceGroup} />
    </div>
  )
}

// "Make it yours" add-ons -- a flat, shared list offered alongside any
// flat-priced Hot Case item at the POS (see
// migrations/create_product_addons.sql), not tied to one specific product.
function AddonManager({
  addons, onToggle, onCreate,
}: {
  addons: Addon[]
  onToggle: (addon: Addon) => void
  onCreate: (name: string, priceCents: number) => void
}) {
  const [name, setName] = useState('')
  const [price, setPrice] = useState('')

  function submit() {
    if (!name.trim() || !price) return
    onCreate(name.trim(), Math.round(parseFloat(price) * 100))
    setName('')
    setPrice('')
  }

  return (
    <div>
      <h2 className="text-lg font-extrabold text-[#4B2B1D] mb-1">Add-Ons</h2>
      <p className="text-sm text-[#6B4E3D] mb-3 max-w-2xl">
        Offered at the POS alongside any flat-priced Hot Case item (the made-to-order breakfast plates) — not tied to one specific product.
      </p>
      <div className="rounded-2xl border border-[#E4C9A1] overflow-hidden mb-4">
        {addons.length === 0 ? (
          <p className="text-sm text-[#9A7E6F] italic p-4">No add-ons yet.</p>
        ) : addons.map((addon, idx) => (
          <div key={addon.id} className={`flex items-center gap-4 px-4 py-3 ${idx > 0 ? 'border-t border-[#E4C9A1]' : ''} ${addon.active ? 'bg-white' : 'bg-[#F7F1E6] opacity-60'}`}>
            <div className="flex-1 min-w-0">
              <p className="font-bold text-[#4B2B1D] truncate">{addon.name}</p>
              <p className="text-xs text-[#9A7E6F]">+${(addon.price_cents / 100).toFixed(2)}</p>
            </div>
            <button
              onClick={() => onToggle(addon)}
              className={`text-xs font-bold rounded-lg px-3 py-1.5 whitespace-nowrap ${addon.active ? 'bg-[#FFF4F5] text-[#D62F3D]' : 'bg-[#EAF7EE] text-[#2F7A4D]'}`}
            >
              {addon.active ? 'Mark unavailable' : 'Mark available'}
            </button>
          </div>
        ))}
      </div>
      <div className="rounded-2xl border border-[#2E527F] bg-[rgba(251,247,240,0.9)] p-5 flex flex-wrap items-end gap-4">
        <div className="flex-1 min-w-[200px]">
          <label className="block text-xs font-bold text-[#6B4E3D] mb-1">Add-on name</label>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Extra bacon"
            className="w-full border border-[#B9A88F] rounded-lg px-3 py-2 text-sm font-semibold"
          />
        </div>
        <div>
          <label className="block text-xs font-bold text-[#6B4E3D] mb-1">Price</label>
          <input
            type="number" min="0" step="0.01"
            value={price}
            onChange={(e) => setPrice(e.target.value)}
            placeholder="0.00"
            className="w-28 border border-[#B9A88F] rounded-lg px-3 py-2 text-sm font-semibold"
          />
        </div>
        <button onClick={submit} className="rounded-xl bg-[#2E527F] text-white text-sm font-bold px-4 py-2">
          Add
        </button>
      </div>
    </div>
  )
}

// Required, no-charge choices a specific flat-priced Hot Case plate's menu
// listing describes (e.g. Egg Platter's "with bacon, turkey bacon, chicken
// sausage or regular sausage") -- see
// migrations/create_product_choice_groups.sql. A group is reusable across
// products; which product uses which group is set on that product's own
// row above (the "Choice of X" select next to Hot Case items).
function ChoiceGroupManager({
  choiceGroups, onCreate,
}: {
  choiceGroups: ChoiceGroup[]
  onCreate: (name: string, options: string[]) => void
}) {
  const [name, setName] = useState('')
  const [optionsText, setOptionsText] = useState('')

  function submit() {
    const options = optionsText.split(',').map((o) => o.trim()).filter(Boolean)
    if (!name.trim() || options.length < 2) return
    onCreate(name.trim(), options)
    setName('')
    setOptionsText('')
  }

  return (
    <div className="mt-10">
      <h2 className="text-lg font-extrabold text-[#4B2B1D] mb-1">Included Choice Groups</h2>
      <p className="text-sm text-[#6B4E3D] mb-3 max-w-2xl">
        A required, no-charge choice a plate's menu listing describes (e.g. "with bacon, turkey bacon, chicken sausage or regular sausage") — doesn't change price, just records what the kitchen should prepare. Link a group to a specific Hot Case item above.
      </p>
      <div className="rounded-2xl border border-[#E4C9A1] overflow-hidden mb-4">
        {choiceGroups.length === 0 ? (
          <p className="text-sm text-[#9A7E6F] italic p-4">No choice groups yet.</p>
        ) : choiceGroups.map((g, idx) => (
          <div key={g.id} className={`px-4 py-3 ${idx > 0 ? 'border-t border-[#E4C9A1]' : ''} bg-white`}>
            <p className="font-bold text-[#4B2B1D]">{g.name}</p>
            <p className="text-xs text-[#9A7E6F]">{g.options.map((o) => o.label).join(' · ')}</p>
          </div>
        ))}
      </div>
      <div className="rounded-2xl border border-[#2E527F] bg-[rgba(251,247,240,0.9)] p-5 flex flex-wrap items-end gap-4">
        <div>
          <label className="block text-xs font-bold text-[#6B4E3D] mb-1">Group name</label>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Protein"
            className="w-40 border border-[#B9A88F] rounded-lg px-3 py-2 text-sm font-semibold"
          />
        </div>
        <div className="flex-1 min-w-[260px]">
          <label className="block text-xs font-bold text-[#6B4E3D] mb-1">Options (comma-separated)</label>
          <input
            value={optionsText}
            onChange={(e) => setOptionsText(e.target.value)}
            placeholder="e.g. Bacon, Turkey Bacon, Chicken Sausage, Regular Sausage"
            className="w-full border border-[#B9A88F] rounded-lg px-3 py-2 text-sm font-semibold"
          />
        </div>
        <button onClick={submit} className="rounded-xl bg-[#2E527F] text-white text-sm font-bold px-4 py-2">
          Add
        </button>
      </div>
    </div>
  )
}

function ItemList({
  items, isHotCase, onToggle, onDaypart, onLabel, choiceGroups, onIncludedChoiceGroup, onTagline,
}: {
  items: CounterProduct[]
  isHotCase: boolean
  onToggle: (item: CounterProduct) => void
  onDaypart: (item: CounterProduct, daypart: CounterProduct['daypart']) => void
  onLabel: (target: { recipeId: number; category: string }) => void
  choiceGroups: ChoiceGroup[]
  onIncludedChoiceGroup: (item: CounterProduct, groupId: number | null) => void
  onTagline: (item: CounterProduct, tagline: string) => void
}) {
  return (
    <div className="rounded-2xl border border-[#E4C9A1] overflow-hidden">
      {items.map((item, idx) => (
        <div
          key={item.id}
          className={`flex items-center gap-4 px-4 py-3 ${idx > 0 ? 'border-t border-[#E4C9A1]' : ''} ${item.active ? 'bg-white' : 'bg-[#F7F1E6] opacity-60'}`}
        >
          <div className="flex-1 min-w-0">
            <p className="font-bold text-[#4B2B1D] truncate">{item.name}</p>
            <p className="text-xs text-[#9A7E6F]">
              {item.pricing_mode === 'format'
                ? `Format-priced · linked to ${item.recipe_name || '—'}`
                : item.pricing_mode === 'variant'
                  ? `${item.variants.map((v) => `${v.label} $${(v.priceCents / 100).toFixed(2)}`).join(' · ')}`
                  : `Flat price · $${((item.flat_price_cents || 0) / 100).toFixed(2)}${item.recipe_name ? ` · linked to ${item.recipe_name}` : ''}`}
              {item.portion_size_label && ` · ${item.portion_size_label}`}
            </p>
            <input
              key={item.id}
              defaultValue={item.tagline || ''}
              onBlur={(e) => onTagline(item, e.target.value)}
              placeholder={'Selling-point line for /order (optional) — e.g. "Hand-breaded, fried to order"'}
              className="mt-1 w-full text-xs text-[#6B4E3D] italic border border-transparent hover:border-[#E4C9A1] focus:border-[#B9A88F] focus:not-italic rounded px-1.5 py-0.5 -mx-1.5 bg-transparent focus:bg-white outline-none"
            />
          </div>

          {isHotCase && (
            <select
              value={item.daypart}
              onChange={(e) => onDaypart(item, e.target.value as CounterProduct['daypart'])}
              className="text-xs font-bold border border-[#B9A88F] rounded-lg px-2 py-1 bg-white text-[#4B2B1D]"
            >
              <option value="all">All day</option>
              <option value="breakfast">Breakfast only</option>
              <option value="lunch">Lunch only</option>
            </select>
          )}

          {isHotCase && item.pricing_mode === 'flat' && (
            <select
              value={item.included_choice_group_id ?? ''}
              onChange={(e) => onIncludedChoiceGroup(item, e.target.value ? Number(e.target.value) : null)}
              className="text-xs font-bold border border-[#B9A88F] rounded-lg px-2 py-1 bg-white text-[#4B2B1D]"
            >
              <option value="">No included choice</option>
              {choiceGroups.map((g) => (
                <option key={g.id} value={g.id}>Choice of {g.name.toLowerCase()}</option>
              ))}
            </select>
          )}

          {item.recipe_id && (
            <button
              onClick={() => onLabel({ recipeId: item.recipe_id!, category: isHotCase ? 'Regular' : (item.product_type_name || 'Default') })}
              className="flex items-center gap-1 text-xs font-bold rounded-lg px-3 py-1.5 whitespace-nowrap bg-[#F3E9D8] text-[#6B4E3D]"
            >
              <Tag className="h-3.5 w-3.5" /> Label
            </button>
          )}

          <button
            onClick={() => onToggle(item)}
            className={`text-xs font-bold rounded-lg px-3 py-1.5 whitespace-nowrap ${item.active ? 'bg-[#FFF4F5] text-[#D62F3D]' : 'bg-[#EAF7EE] text-[#2F7A4D]'}`}
          >
            {item.active ? 'Mark unavailable' : 'Mark available'}
          </button>
        </div>
      ))}
    </div>
  )
}

function RecipeSearch({
  recipes, value, onChange, placeholder,
}: {
  recipes: Recipe[]
  value: Recipe | null
  onChange: (recipe: Recipe | null) => void
  placeholder: string
}) {
  const listId = useRef(`recipe-list-${Math.random().toString(36).slice(2)}`).current
  const [text, setText] = useState(value?.name || '')

  return (
    <>
      <input
        list={listId}
        value={text}
        onChange={(e) => {
          setText(e.target.value)
          const match = recipes.find((r) => r.name.toLowerCase() === e.target.value.toLowerCase())
          onChange(match || null)
        }}
        placeholder={placeholder}
        className="border border-[#B9A88F] rounded-lg px-3 py-2 text-sm font-semibold bg-white min-w-[240px]"
      />
      <datalist id={listId}>
        {recipes.map((r) => <option key={r.recipe_id} value={r.name} />)}
      </datalist>
    </>
  )
}

const NEW_TYPE_VALUE = '__new__'

function AddItemForm({
  section, recipes, productTypes, onCancel, onSave,
}: {
  section: CounterProduct['section']
  recipes: Recipe[]
  productTypes: ProductType[]
  onCancel: () => void
  onSave: (form: {
    name: string
    pricingMode: 'flat' | 'format' | 'variant'
    recipeId: number | null
    flatPriceCents: number | null
    variants: Variant[]
    daypart: CounterProduct['daypart']
    productTypeId: number | null
    newProductTypeName: string | null
    portionSizeLabel: string | null
  }) => void
}) {
  const [recipe, setRecipe] = useState<Recipe | null>(null)
  const [name, setName] = useState('')
  const [nameTouched, setNameTouched] = useState(false)
  const [pricingMode, setPricingMode] = useState<'flat' | 'format' | 'variant'>(section === 'hot_case' ? 'format' : 'flat')
  const [price, setPrice] = useState('')
  const [variants, setVariants] = useState<{ label: string; price: string }[]>([{ label: '', price: '' }, { label: '', price: '' }])
  const [daypart, setDaypart] = useState<CounterProduct['daypart']>('all')
  const [productTypeId, setProductTypeId] = useState<number | typeof NEW_TYPE_VALUE>(productTypes[0]?.id ?? NEW_TYPE_VALUE)
  const [newTypeName, setNewTypeName] = useState('')
  const [portionSizeLabel, setPortionSizeLabel] = useState('')
  const isNewType = productTypeId === NEW_TYPE_VALUE

  // Picking a recipe fills the product name for free -- it's usually the
  // same name, and typing it twice is exactly the kind of busywork this
  // page is supposed to remove. A name the cashier already edited by hand
  // is left alone.
  function handleRecipeChange(r: Recipe | null) {
    setRecipe(r)
    if (r && !nameTouched) setName(r.name)
  }

  function updateVariant(i: number, field: 'label' | 'price', value: string) {
    setVariants((prev) => prev.map((v, idx) => (idx === i ? { ...v, [field]: value } : v)))
  }
  function removeVariant(i: number) {
    setVariants((prev) => prev.filter((_, idx) => idx !== i))
  }

  const validVariants = variants
    .filter((v) => v.label.trim() && v.price !== '')
    .map((v) => ({ label: v.label.trim(), priceCents: Math.round(parseFloat(v.price) * 100) }))

  function submit() {
    if (!name.trim()) return
    if (pricingMode === 'format' && !recipe) return
    if (pricingMode === 'flat' && !price) return
    if (pricingMode === 'variant' && validVariants.length < 2) return
    if (section !== 'hot_case' && isNewType && !newTypeName.trim()) return
    if (section !== 'hot_case' && !isNewType && !productTypeId) return
    onSave({
      name: name.trim(),
      pricingMode,
      recipeId: recipe ? recipe.recipe_id : null,
      flatPriceCents: pricingMode === 'flat' ? Math.round(parseFloat(price) * 100) : null,
      variants: validVariants,
      daypart,
      productTypeId: section === 'hot_case' ? null : (isNewType ? null : (productTypeId as number)),
      newProductTypeName: section !== 'hot_case' && isNewType ? newTypeName.trim() : null,
      portionSizeLabel: section === 'hot_case' ? null : (portionSizeLabel.trim() || null),
    })
  }

  return (
    <div className="rounded-2xl border border-[#2E527F] bg-[rgba(251,247,240,0.9)] p-5 mb-4 flex flex-wrap items-end gap-4">
      <div>
        <label className="block text-xs font-bold text-[#6B4E3D] mb-1">
          Recipe {section === 'hot_case' ? '' : '(optional)'}
        </label>
        <RecipeSearch
          recipes={recipes}
          value={recipe}
          onChange={handleRecipeChange}
          placeholder="Search recipes…"
        />
      </div>

      <div className="flex-1 min-w-[200px]">
        <label className="block text-xs font-bold text-[#6B4E3D] mb-1">Product name</label>
        <input
          value={name}
          onChange={(e) => { setName(e.target.value); setNameTouched(true) }}
          placeholder="e.g. Fried Chicken Burrito"
          className="w-full border border-[#B9A88F] rounded-lg px-3 py-2 text-sm font-semibold"
        />
      </div>

      <div>
        <label className="block text-xs font-bold text-[#6B4E3D] mb-1">Pricing</label>
        <select
          value={pricingMode}
          onChange={(e) => setPricingMode(e.target.value as 'flat' | 'format' | 'variant')}
          className="border border-[#B9A88F] rounded-lg px-3 py-2 text-sm font-semibold bg-white"
        >
          <option value="flat">Flat price</option>
          {section === 'hot_case' && <option value="format">By plate format</option>}
          {section !== 'hot_case' && <option value="variant">Variants (e.g. Small/Large)</option>}
        </select>
      </div>

      {pricingMode === 'flat' && (
        <div>
          <label className="block text-xs font-bold text-[#6B4E3D] mb-1">Price</label>
          <input
            type="number" min="0" step="0.01"
            value={price}
            onChange={(e) => setPrice(e.target.value)}
            placeholder="0.00"
            className="w-28 border border-[#B9A88F] rounded-lg px-3 py-2 text-sm font-semibold"
          />
        </div>
      )}
      {pricingMode === 'variant' && (
        <div className="w-full">
          <label className="block text-xs font-bold text-[#6B4E3D] mb-1">Variants</label>
          <div className="space-y-1.5">
            {variants.map((v, i) => (
              <div key={i} className="flex items-center gap-1.5">
                <input
                  value={v.label}
                  onChange={(e) => updateVariant(i, 'label', e.target.value)}
                  placeholder="e.g. Small"
                  className="w-32 border border-[#B9A88F] rounded-lg px-3 py-1.5 text-sm font-semibold"
                />
                <input
                  type="number" min="0" step="0.01"
                  value={v.price}
                  onChange={(e) => updateVariant(i, 'price', e.target.value)}
                  placeholder="0.00"
                  className="w-24 border border-[#B9A88F] rounded-lg px-3 py-1.5 text-sm font-semibold"
                />
                {variants.length > 2 && (
                  <button onClick={() => removeVariant(i)} className="text-[#9A7E6F]"><X className="h-4 w-4" /></button>
                )}
              </div>
            ))}
          </div>
          <button
            onClick={() => setVariants((prev) => [...prev, { label: '', price: '' }])}
            className="mt-1.5 text-xs font-bold text-[#2E527F] flex items-center gap-1"
          >
            <Plus className="h-3.5 w-3.5" /> Add variant
          </button>
        </div>
      )}
      {pricingMode === 'format' && !recipe && (
        <p className="text-xs font-semibold text-[#D62F3D] self-center">Pick a recipe above — format pricing needs one.</p>
      )}

      {section !== 'hot_case' && (
        <>
          <div>
            <label className="block text-xs font-bold text-[#6B4E3D] mb-1">Product type</label>
            <select
              value={productTypeId}
              onChange={(e) => setProductTypeId(e.target.value === NEW_TYPE_VALUE ? NEW_TYPE_VALUE : Number(e.target.value))}
              className="border border-[#B9A88F] rounded-lg px-3 py-2 text-sm font-semibold bg-white"
            >
              {productTypes.map((pt) => (
                <option key={pt.id} value={pt.id}>{pt.name}</option>
              ))}
              <option value={NEW_TYPE_VALUE}>+ New product type…</option>
            </select>
            {isNewType && (
              <input
                value={newTypeName}
                onChange={(e) => setNewTypeName(e.target.value)}
                placeholder="e.g. Drink"
                className="mt-2 w-full border border-[#2E527F] rounded-lg px-3 py-2 text-sm font-semibold"
                autoFocus
              />
            )}
          </div>
          <div>
            <label className="block text-xs font-bold text-[#6B4E3D] mb-1">Portion size (optional)</label>
            <input
              value={portionSizeLabel}
              onChange={(e) => setPortionSizeLabel(e.target.value)}
              placeholder="e.g. 12 oz"
              className="w-32 border border-[#B9A88F] rounded-lg px-3 py-2 text-sm font-semibold"
            />
          </div>
        </>
      )}

      {section === 'hot_case' && (
        <div>
          <label className="block text-xs font-bold text-[#6B4E3D] mb-1">Daypart</label>
          <select
            value={daypart}
            onChange={(e) => setDaypart(e.target.value as CounterProduct['daypart'])}
            className="border border-[#B9A88F] rounded-lg px-3 py-2 text-sm font-semibold bg-white"
          >
            <option value="all">All day</option>
            <option value="breakfast">Breakfast only</option>
            <option value="lunch">Lunch only</option>
          </select>
        </div>
      )}

      <button onClick={submit} className="rounded-xl bg-[#2E527F] text-white text-sm font-bold px-4 py-2">
        Save
      </button>
      <button onClick={onCancel} className="rounded-xl text-[#9A7E6F] text-sm font-bold px-2 py-2 flex items-center gap-1">
        <X className="h-4 w-4" /> Cancel
      </button>
    </div>
  )
}
