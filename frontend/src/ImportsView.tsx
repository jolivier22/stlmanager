import { useEffect, useRef, useState, type DragEvent } from 'react'
import { Upload, Trash2, Play, Eye, ImagePlus, CheckCircle2, Undo2, AlertTriangle, RefreshCw } from 'lucide-react'

type ImportJob = {
  id: string
  archives: string[]
  project: string
  status: 'queued' | 'running' | 'done' | 'error'
  phase: string
  current: number
  total: number
  error?: string | null
  images?: number
  warnings?: string[]
}

type ImportArchive = {
  name: string
  size: number
  uploaded_at: string
  status: 'pending' | 'queued' | 'running' | 'error'
  error?: string | null
  job?: ImportJob | null
}

type ImportProject = {
  name: string
  path: string
  counts: { images: number, gifs: number, videos: number, archives: number, stls: number }
  thumbnail_path?: string | null
  tags: string[]
  size: number
  archives: string[]
  exists_in_collection: boolean
}

type Props = {
  apiBase: string
  autoProcess: boolean
  pushToast: (text: string, type?: 'info' | 'success' | 'error') => void
  openConfirm: (msg: string, act: () => void) => void
  openProject: (path: string) => void
  fileUrl: (p?: string | null) => string
  formatBytes: (n?: number) => string
}

const ARCHIVE_RE = /\.(zip|7z|rar)$/i

const readError = async (r: Response) => {
  try { const d = await r.json(); return d?.detail || `Erreur ${r.status}` } catch { return `Erreur ${r.status}` }
}

export default function ImportsView({ apiBase, autoProcess, pushToast, openConfirm, openProject, fileUrl, formatBytes }: Props) {
  const [archives, setArchives] = useState<ImportArchive[]>([])
  const [projects, setProjects] = useState<ImportProject[]>([])
  const [jobs, setJobs] = useState<ImportJob[]>([])
  const [loading, setLoading] = useState(false)
  const [selected, setSelected] = useState<string[]>([])
  const [mergeName, setMergeName] = useState('')
  const [uploads, setUploads] = useState<Array<{ name: string, pct: number }>>([])
  const [dragOver, setDragOver] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const seenJobs = useRef<Map<string, string>>(new Map())
  const fileInput = useRef<HTMLInputElement>(null)

  const load = async () => {
    setLoading(true)
    try {
      const r = await fetch(`${apiBase}/imports/`)
      if (!r.ok) { pushToast(await readError(r), 'error'); return }
      const d = await r.json()
      const nextJobs: ImportJob[] = Array.isArray(d?.jobs) ? d.jobs : []
      for (const j of nextJobs) {
        const prev = seenJobs.current.get(j.id)
        if (prev && prev !== j.status) {
          if (j.status === 'done') {
            pushToast(j.images ? `Projet créé : ${j.project} (${j.images} images)` : `Projet créé sans image : ${j.project}`, j.images ? 'success' : 'info')
          } else if (j.status === 'error') {
            pushToast(`Échec : ${j.error || j.project}`, 'error')
          }
        }
        seenJobs.current.set(j.id, j.status)
      }
      const nextArchives: ImportArchive[] = Array.isArray(d?.archives) ? d.archives : []
      setJobs(nextJobs)
      setArchives(nextArchives)
      setProjects(Array.isArray(d?.projects) ? d.projects : [])
      setSelected((prev) => prev.filter((n) => nextArchives.some((a) => a.name === n && (a.status === 'pending' || a.status === 'error'))))
    } catch {
      pushToast('Erreur chargement des imports', 'error')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { load() }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const active = jobs.some((j) => j.status === 'queued' || j.status === 'running')
  useEffect(() => {
    if (!active) return
    const id = setInterval(load, 1500)
    return () => clearInterval(id)
  }, [active]) // eslint-disable-line react-hooks/exhaustive-deps

  const uploadOne = (file: File) => new Promise<void>((resolve) => {
    const xhr = new XMLHttpRequest()
    const url = `${apiBase}/imports/upload?filename=${encodeURIComponent(file.name)}&auto_process=${autoProcess ? 'true' : 'false'}`
    xhr.open('POST', url)
    xhr.setRequestHeader('Content-Type', 'application/octet-stream')
    xhr.upload.onprogress = (e) => {
      if (!e.lengthComputable) return
      const pct = Math.round((e.loaded / e.total) * 100)
      setUploads((prev) => prev.map((u) => u.name === file.name ? { ...u, pct } : u))
    }
    xhr.onloadend = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        pushToast(`Archive envoyée : ${file.name}`, 'success')
      } else {
        let msg = `Upload échoué (${xhr.status || 'réseau'})`
        try { msg = JSON.parse(xhr.responseText)?.detail || msg } catch {}
        pushToast(`${file.name} : ${msg}`, 'error')
      }
      setUploads((prev) => prev.filter((u) => u.name !== file.name))
      resolve()
    }
    xhr.send(file)
  })

  const uploadFiles = async (list: FileList | File[] | null) => {
    const files = Array.from(list || [])
    const valid = files.filter((f) => ARCHIVE_RE.test(f.name))
    if (valid.length < files.length) pushToast('Fichiers ignorés : seuls .zip, .7z et .rar sont acceptés', 'info')
    if (!valid.length) return
    setUploads((prev) => [...prev, ...valid.map((f) => ({ name: f.name, pct: 0 }))])
    for (const f of valid) {
      await uploadOne(f)
      await load()
    }
  }

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault()
    setDragOver(false)
    uploadFiles(e.dataTransfer?.files || null)
  }

  const processArchives = async (names: string[], projectName?: string) => {
    try {
      const r = await fetch(`${apiBase}/imports/process`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ archives: names, project_name: projectName || null }),
      })
      if (!r.ok) { pushToast(await readError(r), 'error'); return }
      const d = await r.json().catch(() => ({}))
      if (d?.job?.id) seenJobs.current.set(d.job.id, d.job.status)
      setSelected([])
      setMergeName('')
      await load()
    } catch {
      pushToast('Erreur lancement du traitement', 'error')
    }
  }

  const deleteArchive = async (name: string) => {
    const r = await fetch(`${apiBase}/imports/archives/delete?name=${encodeURIComponent(name)}`, { method: 'POST' })
    if (!r.ok) { pushToast(await readError(r), 'error'); return }
    pushToast('Archive supprimée', 'success')
    await load()
  }

  const publish = async (p: ImportProject) => {
    setBusy(p.name)
    try {
      const r = await fetch(`${apiBase}/imports/projects/publish?name=${encodeURIComponent(p.name)}`, { method: 'POST' })
      if (!r.ok) { pushToast(await readError(r), 'error'); return }
      pushToast(`« ${p.name} » ajouté à la collection`, 'success')
      await load()
    } catch {
      pushToast('Erreur lors de la validation', 'error')
    } finally {
      setBusy(null)
    }
  }

  const discard = async (p: ImportProject, restore: boolean) => {
    const r = await fetch(`${apiBase}/imports/projects/discard?name=${encodeURIComponent(p.name)}&restore_archives=${restore ? 'true' : 'false'}`, { method: 'POST' })
    if (!r.ok) { pushToast(await readError(r), 'error'); return }
    pushToast(restore ? 'Projet annulé, archive(s) remise(s) dans la liste' : 'Projet supprimé', 'success')
    await load()
  }

  const addImages = (p: ImportProject) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.multiple = true
    input.accept = '.jpg,.jpeg,.png,.webp,.bmp'
    input.onchange = async () => {
      const files = Array.from(input.files || [])
      if (!files.length) return
      const fd = new FormData()
      files.forEach((f) => fd.append('files', f, f.name))
      setBusy(p.name)
      try {
        const r = await fetch(`${apiBase}/imports/projects/images?name=${encodeURIComponent(p.name)}`, { method: 'POST', body: fd })
        if (!r.ok) { pushToast(await readError(r), 'error'); return }
        const d = await r.json().catch(() => ({}))
        pushToast(`${d?.added ?? files.length} image(s) ajoutée(s)`, 'success')
        await load()
      } catch {
        pushToast('Erreur ajout des images', 'error')
      } finally {
        setBusy(null)
      }
    }
    input.click()
  }

  const toggleSelect = (name: string) => setSelected((prev) => prev.includes(name) ? prev.filter((n) => n !== name) : [...prev, name])

  const statusLabel = (a: ImportArchive) => {
    if (a.status === 'running' && a.job) {
      const prog = a.job.total ? ` (${a.job.current}/${a.job.total})` : ''
      return <span className="text-sky-300 inline-flex items-center gap-1"><RefreshCw size={12} className="animate-spin" />{a.job.phase}{prog}</span>
    }
    if (a.status === 'queued') return <span className="text-zinc-300">Dans la file…</span>
    if (a.status === 'error') return <span className="text-red-300" title={a.error || ''}>Erreur : {a.error}</span>
    return <span className="text-zinc-400">En attente</span>
  }

  const selectable = (a: ImportArchive) => a.status === 'pending' || a.status === 'error'

  return (
    <div className="space-y-8">
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-semibold text-zinc-100">Imports</h2>
        <button onClick={load} className="px-3 py-1.5 rounded-md bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 text-zinc-100 inline-flex items-center gap-2 text-sm">
          <RefreshCw size={14} className={loading ? 'animate-spin' : ''} /> Rafraîchir
        </button>
      </div>

      <div
        onDragOver={(e) => { e.preventDefault(); setDragOver(true) }}
        onDragLeave={() => setDragOver(false)}
        onDrop={onDrop}
        onClick={() => fileInput.current?.click()}
        className={`cursor-pointer rounded-lg border-2 border-dashed p-8 text-center transition-colors ${dragOver ? 'border-blue-500 bg-blue-950/30' : 'border-zinc-700 bg-zinc-900 hover:border-zinc-500'}`}
      >
        <Upload className="mx-auto mb-2 text-zinc-400" size={28} />
        <div className="text-zinc-200">Glisse tes archives ici ou clique pour choisir</div>
        <div className="text-xs text-zinc-500 mt-1">
          .zip, .7z, .rar · {autoProcess ? 'le projet sera créé automatiquement après l’upload' : 'création du projet manuelle (modifiable dans Configuration)'}
        </div>
        <input ref={fileInput} type="file" multiple accept=".zip,.7z,.rar" className="hidden" onChange={(e) => { uploadFiles(e.target.files); e.target.value = '' }} />
      </div>

      {uploads.length > 0 && (
        <div className="space-y-2">
          {uploads.map((u) => (
            <div key={u.name} className="text-sm text-zinc-300">
              <div className="flex justify-between"><span className="truncate">{u.name}</span><span>{u.pct}%</span></div>
              <div className="h-1.5 rounded bg-zinc-800 overflow-hidden"><div className="h-full bg-blue-600" style={{ width: `${u.pct}%` }} /></div>
            </div>
          ))}
        </div>
      )}

      <section>
        <h3 className="text-md font-semibold text-zinc-100 mb-2">Archives uploadées ({archives.length})</h3>
        {selected.length >= 2 && (
          <div className="mb-3 flex flex-wrap items-center gap-2 rounded-md border border-zinc-700 bg-zinc-900 p-2 text-sm">
            <span className="text-zinc-300">{selected.length} archives sélectionnées → un seul projet :</span>
            <input
              value={mergeName}
              onChange={(e) => setMergeName(e.target.value)}
              placeholder={selected[0].replace(ARCHIVE_RE, '')}
              className="px-2 py-1 rounded bg-zinc-950 border border-zinc-700 text-zinc-100 min-w-[240px]"
            />
            <button onClick={() => processArchives(selected, mergeName.trim() || selected[0].replace(ARCHIVE_RE, ''))} className="px-3 py-1 rounded bg-blue-600 hover:bg-blue-500 text-white inline-flex items-center gap-1">
              <Play size={14} /> Créer le projet
            </button>
          </div>
        )}
        {archives.length === 0 ? (
          <div className="text-sm text-zinc-500">Aucune archive en attente.</div>
        ) : (
          <div className="rounded-lg border border-zinc-800 divide-y divide-zinc-800">
            {archives.map((a) => (
              <div key={a.name} className="flex items-center gap-3 px-3 py-2 text-sm">
                <input type="checkbox" disabled={!selectable(a)} checked={selected.includes(a.name)} onChange={() => toggleSelect(a.name)} title="Sélectionner pour regrouper plusieurs archives dans un projet" />
                <div className="flex-1 min-w-0">
                  <div className="text-zinc-100 truncate" title={a.name}>{a.name}</div>
                  <div className="text-xs text-zinc-500">{formatBytes(a.size)} · {new Date(a.uploaded_at).toLocaleString()}</div>
                </div>
                <div className="text-xs max-w-[40%] truncate">{statusLabel(a)}</div>
                <button
                  disabled={!selectable(a)}
                  onClick={() => processArchives([a.name])}
                  className="px-2 py-1 rounded bg-blue-600 hover:bg-blue-500 text-white text-xs inline-flex items-center gap-1 disabled:opacity-40"
                  title="Extraire les images et créer le projet temporaire"
                >
                  <Play size={12} /> {a.status === 'error' ? 'Réessayer' : 'Créer le projet'}
                </button>
                <button
                  disabled={!selectable(a)}
                  onClick={() => openConfirm(`Supprimer l'archive "${a.name}" ?`, () => deleteArchive(a.name))}
                  className="p-1.5 rounded bg-zinc-800 hover:bg-zinc-700 border border-red-800 text-red-200 disabled:opacity-40"
                  title="Supprimer l'archive"
                >
                  <Trash2 size={14} />
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      <section>
        <h3 className="text-md font-semibold text-zinc-100 mb-2">Projets temporaires ({projects.length})</h3>
        {projects.length === 0 ? (
          <div className="text-sm text-zinc-500">Aucun projet en attente de validation.</div>
        ) : (
          <div className="grid gap-3 grid-cols-1 lg:grid-cols-2">
            {projects.map((p) => (
              <div key={p.path} className="flex gap-3 rounded-lg border border-zinc-800 bg-zinc-900 p-3">
                <button onClick={() => openProject(p.path)} className="w-24 aspect-[3/4] flex-shrink-0 overflow-hidden rounded border border-zinc-700 bg-zinc-800" title="Voir le projet">
                  {p.thumbnail_path ? <img src={fileUrl(p.thumbnail_path)} className="w-full h-full object-cover" /> : <ImagePlus className="m-auto mt-8 text-zinc-500" />}
                </button>
                <div className="flex-1 min-w-0 text-sm">
                  <div className="font-semibold text-zinc-100 truncate" title={p.name}>{p.name}</div>
                  <div className="text-xs text-zinc-400 mt-0.5">
                    Images : {p.counts.images} · Archives : {p.counts.archives} · STL : {p.counts.stls} · {formatBytes(p.size)}
                  </div>
                  {p.tags.length > 0 && <div className="text-xs text-zinc-400 mt-0.5 truncate">Tags : {p.tags.join(', ')}</div>}
                  {p.counts.images === 0 && (
                    <div className="mt-1 text-xs text-amber-300 inline-flex items-center gap-1"><AlertTriangle size={12} /> Aucune image trouvée dans l’archive : ajoute des images.</div>
                  )}
                  {p.exists_in_collection && (
                    <div className="mt-1 text-xs text-red-300 inline-flex items-center gap-1"><AlertTriangle size={12} /> Ce nom existe déjà dans la collection : renomme le projet (Voir).</div>
                  )}
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    <button onClick={() => openProject(p.path)} className="px-2 py-1 rounded bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 text-zinc-100 text-xs inline-flex items-center gap-1"><Eye size={12} /> Voir</button>
                    <button disabled={busy === p.name} onClick={() => addImages(p)} className="px-2 py-1 rounded bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 text-zinc-100 text-xs inline-flex items-center gap-1 disabled:opacity-40"><ImagePlus size={12} /> Ajouter des images</button>
                    <button disabled={busy === p.name || p.exists_in_collection} onClick={() => publish(p)} className="px-2 py-1 rounded bg-emerald-700 hover:bg-emerald-600 text-white text-xs inline-flex items-center gap-1 disabled:opacity-40"><CheckCircle2 size={12} /> Valider → Collection</button>
                    <button onClick={() => openConfirm(`Annuler "${p.name}" ? Les images extraites seront supprimées et l'archive remise dans la liste.`, () => discard(p, true))} className="px-2 py-1 rounded bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 text-zinc-100 text-xs inline-flex items-center gap-1" title="Supprimer le projet temporaire et remettre l'archive dans la liste"><Undo2 size={12} /> Annuler</button>
                    <button onClick={() => openConfirm(`Supprimer définitivement "${p.name}" et ses archives ?`, () => discard(p, false))} className="p-1.5 rounded bg-zinc-800 hover:bg-zinc-700 border border-red-800 text-red-200" title="Supprimer le projet temporaire et ses archives"><Trash2 size={12} /></button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  )
}
