import { useState, useEffect } from 'react'
import axios from 'axios'
import { X, FileText } from 'lucide-react'

// Entry form for dish_label_data -- the FDA Nutrition Facts data a product
// needs before it can print a real meal label (see the backend's
// adminLabels.js / labelRenderer.js, built earlier). Keyed by (recipeId,
// category) exactly like the label system itself -- category is whatever
// the product is priced/grouped by (a plate format like "Regular" for
// Hot Case, or a product type name like "Drinks" for Grab & Go).

const ALLOWED_ALLERGENS = ['milk', 'eggs', 'fish', 'shellfish', 'tree nuts', 'peanuts', 'wheat', 'soy', 'sesame']

const NUMBER_FIELDS: { key: string; label: string; unit: string }[] = [
  { key: 'net_weight_g', label: 'Net weight', unit: 'g' },
  { key: 'shelf_life_days', label: 'Shelf life', unit: 'days' },
  { key: 'serving_size_g', label: 'Serving size', unit: 'g' },
  { key: 'servings_per_container', label: 'Servings per container', unit: '' },
  { key: 'calories', label: 'Calories', unit: '' },
  { key: 'total_fat_g', label: 'Total fat', unit: 'g' },
  { key: 'saturated_fat_g', label: 'Saturated fat', unit: 'g' },
  { key: 'trans_fat_g', label: 'Trans fat', unit: 'g' },
  { key: 'cholesterol_mg', label: 'Cholesterol', unit: 'mg' },
  { key: 'sodium_mg', label: 'Sodium', unit: 'mg' },
  { key: 'total_carb_g', label: 'Total carbohydrate', unit: 'g' },
  { key: 'fiber_g', label: 'Dietary fiber', unit: 'g' },
  { key: 'total_sugars_g', label: 'Total sugars', unit: 'g' },
  { key: 'added_sugars_g', label: 'Added sugars', unit: 'g' },
  { key: 'protein_g', label: 'Protein', unit: 'g' },
  { key: 'vitamin_d_mcg', label: 'Vitamin D', unit: 'mcg' },
  { key: 'calcium_mg', label: 'Calcium', unit: 'mg' },
  { key: 'iron_mg', label: 'Iron', unit: 'mg' },
  { key: 'potassium_mg', label: 'Potassium', unit: 'mg' },
]

function apiUrl() {
  return import.meta.env.VITE_API_BASE_URL
}
function authConfig() {
  return { headers: { Authorization: `Bearer ${localStorage.getItem('token')}` } }
}

export function LabelDataForm({
  recipeId, category, onClose,
}: {
  recipeId: number
  category: string
  onClose: () => void
}) {
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [missingFields, setMissingFields] = useState<string[]>([])
  const [values, setValues] = useState<Record<string, string>>({})
  const [allergens, setAllergens] = useState<Set<string>>(new Set())
  const [ingredients, setIngredients] = useState('')
  const [displayName, setDisplayName] = useState('')

  useEffect(() => {
    let cancelled = false
    async function load() {
      try {
        const res = await axios.get(`${apiUrl()}/api/admin/labels/dish-data/${recipeId}/${encodeURIComponent(category)}`, authConfig())
        if (cancelled) return
        const row = res.data.data
        if (row) {
          const next: Record<string, string> = {}
          for (const f of NUMBER_FIELDS) next[f.key] = row[f.key] != null ? String(row[f.key]) : ''
          setValues(next)
          setAllergens(new Set(row.allergens || []))
          setIngredients(row.ingredients || '')
          setDisplayName(row.display_name || '')
          setMissingFields(row.missing_fields || [])
        }
      } catch (err) {
        console.error('Error loading label data:', err)
        setError('Failed to load label data')
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    load()
    return () => { cancelled = true }
  }, [recipeId, category])

  async function save() {
    setSaving(true)
    setError(null)
    try {
      const body: Record<string, unknown> = {
        display_name: displayName || null,
        ingredients: ingredients || null,
        allergens: Array.from(allergens),
      }
      for (const f of NUMBER_FIELDS) {
        body[f.key] = values[f.key] === '' || values[f.key] == null ? null : Number(values[f.key])
      }
      const res = await axios.put(
        `${apiUrl()}/api/admin/labels/dish-data/${recipeId}/${encodeURIComponent(category)}`,
        body,
        authConfig()
      )
      setMissingFields(res.data.data.missing_fields || [])
    } catch (err: any) {
      console.error('Error saving label data:', err)
      setError(err.response?.data?.error || 'Failed to save label data')
    } finally {
      setSaving(false)
    }
  }

  async function viewLabel() {
    setError(null)
    try {
      const res = await axios.get(
        `${apiUrl()}/api/admin/labels/dish-data/${recipeId}/${encodeURIComponent(category)}/preview-pdf`,
        { ...authConfig(), responseType: 'blob' }
      )
      const url = URL.createObjectURL(new Blob([res.data], { type: 'application/pdf' }))
      window.open(url, '_blank')
    } catch (err: any) {
      console.error('Error loading label preview:', err)
      // Error responses come back as a blob too (responseType: 'blob'
      // applies to the whole request), so the JSON error body has to be
      // read out of it instead of off err.response.data directly.
      if (err.response?.data instanceof Blob) {
        try {
          const text = await err.response.data.text()
          setError(JSON.parse(text).error || 'Failed to load label preview')
          return
        } catch {
          // fall through to generic message
        }
      }
      setError('Failed to load label preview')
    }
  }

  function toggleAllergen(a: string) {
    setAllergens((prev) => {
      const next = new Set(prev)
      if (next.has(a)) next.delete(a); else next.add(a)
      return next
    })
  }

  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-6">
      <div className="bg-[#FFF8EF] rounded-2xl max-w-3xl w-full max-h-[85vh] overflow-y-auto p-6">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-lg font-extrabold text-[#4B2B1D]">Label data — {category}</h2>
          <button onClick={onClose} className="text-[#9A7E6F]"><X className="h-5 w-5" /></button>
        </div>

        {loading ? (
          <p className="text-sm text-[#6B4E3D]">Loading…</p>
        ) : (
          <>
            {missingFields.length > 0 ? (
              <div className="rounded-xl border border-[#D9A441] bg-[#FFF8E1] p-3 mb-4 text-xs font-semibold text-[#8A6B23]">
                Not label-ready yet — missing: {missingFields.join(', ')}
              </div>
            ) : (
              <div className="flex items-center justify-between rounded-xl border border-[#2F7A4D] bg-[#EAF7EE] p-3 mb-4">
                <span className="text-xs font-bold text-[#2F7A4D]">✓ Label-ready</span>
                <button
                  onClick={viewLabel}
                  className="flex items-center gap-1.5 text-xs font-bold rounded-lg bg-[#2F7A4D] text-white px-3 py-1.5"
                >
                  <FileText className="h-3.5 w-3.5" /> View label PDF
                </button>
              </div>
            )}
            {error && (
              <div className="rounded-xl border border-[#D62F3D] bg-[#FFF4F5] p-3 mb-4 text-xs font-bold text-[#D62F3D]">{error}</div>
            )}

            <div className="mb-4">
              <label className="block text-xs font-bold text-[#6B4E3D] mb-1">Display name on label (optional)</label>
              <input
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                className="w-full border border-[#B9A88F] rounded-lg px-3 py-2 text-sm font-semibold"
              />
            </div>

            <div className="mb-4">
              <label className="block text-xs font-bold text-[#6B4E3D] mb-1">Ingredients (descending by weight)</label>
              <textarea
                value={ingredients}
                onChange={(e) => setIngredients(e.target.value)}
                rows={2}
                className="w-full border border-[#B9A88F] rounded-lg px-3 py-2 text-sm"
              />
            </div>

            <div className="mb-4">
              <label className="block text-xs font-bold text-[#6B4E3D] mb-1">Allergens</label>
              <div className="flex flex-wrap gap-2">
                {ALLOWED_ALLERGENS.map((a) => (
                  <button
                    key={a}
                    onClick={() => toggleAllergen(a)}
                    className={`text-xs font-bold px-3 py-1.5 rounded-full border-2 ${allergens.has(a) ? 'bg-[#2E527F] border-[#2E527F] text-white' : 'border-[#B9A88F] text-[#6B4E3D]'}`}
                  >
                    {a}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-3 gap-3 mb-5">
              {NUMBER_FIELDS.map((f) => (
                <div key={f.key}>
                  <label className="block text-xs font-bold text-[#6B4E3D] mb-1">{f.label}{f.unit && ` (${f.unit})`}</label>
                  <input
                    type="number" step="any"
                    value={values[f.key] || ''}
                    onChange={(e) => setValues({ ...values, [f.key]: e.target.value })}
                    className="w-full border border-[#B9A88F] rounded-lg px-2 py-1.5 text-sm"
                  />
                </div>
              ))}
            </div>

            <div className="flex gap-3">
              <button
                onClick={save}
                disabled={saving}
                className="rounded-xl bg-[#2E527F] disabled:opacity-60 text-white text-sm font-bold px-5 py-2.5"
              >
                {saving ? 'Saving…' : 'Save label data'}
              </button>
              <button onClick={onClose} className="rounded-xl text-[#9A7E6F] text-sm font-bold px-3 py-2.5">Close</button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
