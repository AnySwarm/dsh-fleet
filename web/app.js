const element = id => document.getElementById(id)
const fleets = element('fleets')
const status = element('connection')
const messages = element('messages')
let stream
let selected

async function get(path) {
  const response = await fetch(`/dsh-fleet/api/${path}`, { credentials: 'same-origin' })
  if (response.status === 401 || response.status === 403) throw new Error('Open this Console from your signed-in DSH browser.')
  if (!response.ok) throw new Error('Fleet data is unavailable.')
  return response.json()
}

async function showRoster(id) {
  const roster = await get(`fleets/${id}/roster`)
  if (id !== selected) return
  element('lead').textContent = roster.connected ? 'Lead connected' : 'Waiting for a Lead Session'
  element('workers').replaceChildren(...roster.workers.map(worker => {
    const row = document.createElement('tr')
    for (const content of [worker.name ?? worker.id, worker.state, worker.branch ?? 'Preparing']) {
      const cell = document.createElement('td')
      cell.textContent = content
      row.append(cell)
    }
    return row
  }))
}

async function showDiff(id) {
  const diff = await get(`fleets/${id}/diff`)
  if (id !== selected) return
  element('commit').textContent = `${diff.commit}${diff.truncated ? ' (preview clipped)' : ''}`
  element('diff').textContent = diff.patch || 'No verified changes yet.'
}

function showMessage(message) {
  const row = document.createElement('li')
  const title = document.createElement('strong')
  title.textContent = `${message.from} → ${message.to} · ${message.kind}`
  const time = document.createElement('time')
  time.dateTime = message.createdAt
  time.textContent = new Date(message.createdAt).toLocaleTimeString()
  const body = document.createElement('p')
  body.textContent = message.text
  row.append(title, time, body)
  messages.prepend(row)
  if (messages.childElementCount > 200) messages.lastElementChild.remove()
}

function report(error) { status.textContent = error.message }

async function showFleet(id) {
  stream?.close()
  selected = id
  messages.replaceChildren()
  element('workers').replaceChildren()
  element('lead').textContent = ''
  element('commit').textContent = ''
  element('diff').textContent = ''
  if (!id) { status.textContent = 'No Fleets yet'; return }
  history.replaceState(null, '', `?fleet=${encodeURIComponent(id)}`)
  status.textContent = 'Connecting'
  stream = new EventSource(`/dsh-fleet/api/fleets/${id}/events`)
  stream.onopen = () => { if (id === selected) status.textContent = 'Live' }
  stream.onerror = () => { if (id === selected) status.textContent = 'Reconnecting' }
  stream.addEventListener('message', event => { if (id === selected) showMessage(JSON.parse(event.data)) })
  for (const event of ['worker', 'lead']) stream.addEventListener(event, () => showRoster(id).catch(report))
  stream.addEventListener('integration', () => Promise.all([showDiff(id), showRoster(id)]).catch(report))
  await Promise.all([showRoster(id), showDiff(id)])
}

async function loadFleets() {
  const items = await get('fleets')
  const query = new URLSearchParams(location.search).get('fleet')
  fleets.replaceChildren(...items.map(item => new Option(`${item.projectRoot.split('/').at(-1)} · ${item.id.slice(0, 8)}`, item.id)))
  const initial = items.find(item => item.id === query) ?? items.at(-1)
  if (initial) fleets.value = initial.id
  return showFleet(initial?.id)
}

fleets.addEventListener('change', () => showFleet(fleets.value).catch(report))
element('refresh').addEventListener('click', () => loadFleets().catch(report))
window.addEventListener('pagehide', () => stream?.close())
loadFleets().catch(report)
