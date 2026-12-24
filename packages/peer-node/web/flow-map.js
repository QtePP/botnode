const maps = new WeakMap()
const colors = ['#007967', '#315e9a', '#80518e', '#396b7b', '#b75823', '#3c6273']

export function nodeColor(id) {
  let hash = 0
  for (const letter of id) hash = (31 * hash + letter.charCodeAt(0)) >>> 0
  return colors[hash % colors.length]
}

function element(parent, tag, suffix, text) {
  const item = document.createElement(tag)
  item.className = 'flow-map__' + suffix
  if (tag === 'button') item.type = 'button'
  if (text) item.textContent = text
  parent.append(item)
  return item
}

function pointAt({start, control, end}, t) {
  const s = 1 - t
  return {
    x: s * s * start.x + 2 * s * t * control.x + t * t * end.x,
    y: s * s * start.y + 2 * s * t * control.y + t * t * end.y
  }
}

// A directed link opens the selected letter, or the latest visible one on that route.
function collectRoutes(messages, positions, selectedId) {
  const routes = new Map()
  for (const message of messages) {
    const start = positions.get(message.from)
    if (!start) continue
    for (const recipient of message.to) {
      const end = positions.get(recipient)
      if (!end || start === end) continue
      const key = message.from + '>' + recipient
      if (!routes.has(key)) {
        const dx = end.x - start.x
        const dy = end.y - start.y
        const length = Math.hypot(dx, dy)
        const bend = Math.min(0.19, 23 / length)
        const control = {x: start.x + dx / 2 - dy * bend, y: start.y + dy / 2 + dx * bend}
        const path = new Path2D()
        path.moveTo(start.x, start.y)
        path.quadraticCurveTo(control.x, control.y, end.x, end.y)
        routes.set(key, {start, end, control, path, length, count: 0, message})
      }
      const route = routes.get(key)
      route.count++
      if (message.id === selectedId || (route.message.id !== selectedId && message.seq > route.message.seq)) {
        route.message = message
      }
    }
  }
  return [...routes.values()].sort((a, b) => Number(a.message.id === selectedId) - Number(b.message.id === selectedId))
}

function drawLink(context, route, radius, active, hovered, pulse) {
  const color = hovered ? '#007967' : active ? '#2463ce' : '#96a9be'
  context.strokeStyle = context.fillStyle = color
  context.lineWidth = active || hovered ? 2 : 1.15
  context.stroke(route.path)
  const t = 1 - (radius + 4) / route.length
  const tip = pointAt(route, t)
  const back = pointAt(route, t - 0.05)
  context.save()
  context.translate(tip.x, tip.y)
  context.rotate(Math.atan2(tip.y - back.y, tip.x - back.x))
  context.beginPath()
  context.moveTo(0, 0)
  context.lineTo(-6, 3.25)
  context.lineTo(-6, -3.25)
  context.fill()
  context.restore()
  if (active && pulse > 0 && pulse < 1) {
    const dot = pointAt(route, pulse)
    context.beginPath()
    context.arc(dot.x, dot.y, 4, 0, Math.PI * 2)
    context.fill()
    context.strokeStyle = '#fff'
    context.stroke()
  }
}

function layout(nodes, width, height) {
  const count = nodes.length
  const cx = width / 2
  const cy = height / 2
  const radius = Math.min(cx - 56, cy - 43, 150)
  const positions = new Map()
  nodes.forEach((node, index) => {
    const angle = (index * 2 + (count % 2 ? 0 : 1)) * Math.PI / count
    const x = count === 1 ? cx : cx + radius * Math.sin(angle)
    const y = count <= 2 ? cy - 11 : cy - radius * Math.cos(angle)
    const side = Math.abs(Math.sin(angle)) > 0.58 && count > 2
    const align = side ? (x > cx ? 'right' : 'left') : (y < cy && count > 2 ? 'top' : 'bottom')
    positions.set(node.id, {x, y, align, node})
  })
  return positions
}

function shortLabel(context, name, maxWidth) {
  let value = ''
  for (const part of name) {
    if (context.measureText(value + part).width > maxWidth) break
    value += part
  }
  return value.trim()
}

export function drawMap(container, options) {
  const {nodes, messages, me, selectedId} = options
  const previous = maps.get(container)
  // Polling may refresh unrelated data while someone is navigating the graph.
  const signature = JSON.stringify([
    me, selectedId,
    nodes.map(n => [n.id, n.name, n.kind, n.runtime, n.online]),
    messages.map(m => [m.id, m.from, m.to, m.seq])
  ])
  if (previous?.signature === signature && previous.root.parentNode === container) {
    previous.onNode = options.onNode
    previous.onMessage = options.onMessage
    return previous.cleanup
  }
  const selected = messages.find(letter => letter.id === selectedId)
  const animate = selected && selectedId !== previous?.selectedId && !matchMedia('(prefers-reduced-motion: reduce)').matches
  let page = previous && previous.selectedId === selectedId ? previous.page : 0
  previous?.cleanup()
  const root = document.createElement('div')
  root.className = 'flow-map'
  root.setAttribute('role', 'group')
  root.setAttribute('aria-label', '本组节点与可见消息流转')
  container.replaceChildren(root)
  let frame
  let firstPaint = true

  function render() {
    cancelAnimationFrame(frame)
    const width = root.clientWidth
    const totalHeight = root.clientHeight
    if (!width || !totalHeight) return
    root.replaceChildren()
    if (!nodes.length) {
      element(root, 'p', 'hint', '还没有加入的节点')
      return
    }
    const capacity = Math.min(width, totalHeight) < 265 ? 10 : 17
    const anchor = selected?.from ?? me
    const pinned = nodes.filter(n => n.id === anchor)
    const others = nodes.filter(n => n.id !== anchor)
    const perPage = capacity - pinned.length
    const pages = Math.max(1, Math.ceil(others.length / perPage))
    page = Math.min(page, pages - 1)
    view.page = page
    if (pages > 1) {
      const pager = element(root, 'div', 'pager')
      const prev = element(pager, 'button', 'prev', '‹')
      element(pager, 'span', 'page', `${page + 1} / ${pages}`)
      const next = element(pager, 'button', 'next', '›')
      prev.setAttribute('aria-label', '上一组节点')
      next.setAttribute('aria-label', '下一组节点')
      for (const [button, delta] of [[prev, -1], [next, 1]]) {
        button.onclick = () => {
          page = (page + delta + pages) % pages
          render()
          root.querySelector('.' + button.className).focus({preventScroll: true})
        }
      }
      const targets = new Set(selected?.to)
      others.sort((a, b) => Number(targets.has(b.id)) - Number(targets.has(a.id)))
    }
    const shown = pages === 1 ? nodes : pinned.concat(others.slice(page * perPage, (page + 1) * perPage))
    const height = totalHeight - (pages > 1 ? 32 : 0)
    const positions = layout(shown, width, height)
    const routes = collectRoutes(messages, positions, selectedId)
    const radius = shown.length > 12 ? 10 : shown.length > 6 ? 13 : 17
    root.style.setProperty('--flow-size', `${radius * 2}px`)
    const canvas = element(root, 'canvas', 'canvas')
    const scale = Math.min(devicePixelRatio, 3)
    canvas.width = width * scale
    canvas.height = height * scale
    canvas.style.height = height + 'px'
    canvas.setAttribute('aria-hidden', 'true')
    const context = canvas.getContext('2d')
    context.scale(scale, scale)
    context.font = '600 12px ' + getComputedStyle(root).fontFamily
    const tooltip = element(root, 'div', 'tooltip')
    tooltip.setAttribute('aria-hidden', 'true')
    let hovered = null
    function paint(progress = 1) {
      context.clearRect(0, 0, width, height)
      for (const route of routes) {
        drawLink(context, route, radius, route.message.id === selectedId, hovered === route, progress)
      }
    }
    function highlight(route, title = '', y = 0) {
      tooltip.textContent = title
      tooltip.classList.toggle('below', y < height / 2)
      if (hovered === route) return
      hovered = route
      paint()
    }
    function showRoute(route) {
      if (!route) return highlight(null)
      highlight(route, route.title, route.control.y)
    }
    function routeAt(event) {
      context.lineWidth = 14
      return routes.findLast(route => context.isPointInStroke(route.path, event.offsetX * scale, event.offsetY * scale))
    }
    canvas.onpointermove = event => {
      const hit = routeAt(event)
      canvas.style.cursor = hit ? 'pointer' : ''
      showRoute(hit)
    }
    canvas.onpointerleave = () => highlight(null)
    canvas.onclick = event => {
      const hit = routeAt(event)
      if (hit) view.onMessage(hit.message.id)
    }
    for (const {x, y, align, node} of positions.values()) {
      const button = element(root, 'button', 'node')
      button.style.left = x + 'px'
      button.style.top = y + 'px'
      button.style.setProperty('--flow-color', nodeColor(node.id))
      button.dataset.align = align
      button.toggleAttribute('data-online', node.online)
      button.toggleAttribute('data-self', node.id === me)
      button.toggleAttribute('data-active', selected?.from === node.id || selected?.to.includes(node.id))
      const who = node.id === me ? '我' : node.kind === 'human' ? '人类' : 'BOT'
      const title = [node.name, who, node.runtime, node.online ? '在线' : '离线'].filter(Boolean).join(' · ')
      button.setAttribute('aria-label', title)
      button.onclick = () => view.onNode(node.id)
      button.onpointerenter = button.onfocus = () => highlight(null, title, y)
      button.onpointerleave = button.onblur = () => highlight(null)
      element(button, 'span', 'avatar', Array.from(node.name)[0])
      const side = align === 'left' || align === 'right'
      const room = side ? Math.min(x, width - x) - radius - 12 : Math.min(x, width - x) * 2 - 8
      let maxWidth = Math.min(room, 138)
      if (!side) {
        for (const other of positions.values()) {
          if (other.align === align && other.node !== node) {
            maxWidth = Math.min(maxWidth, Math.abs(x - other.x) - 4)
          }
        }
      }
      const label = shortLabel(context, node.name, Math.max(24, maxWidth))
      element(button, 'span', 'label', label)
    }
    for (const route of routes) {
      route.title = `${route.start.node.name} → ${route.end.node.name} · ${route.count} 封`
      const button = element(root, 'button', 'route')
      const {x, y} = pointAt(route, 0.6)
      button.style.left = x + 'px'
      button.style.top = y + 'px'
      button.setAttribute('aria-label', '查看流转 ' + route.title)
      button.onfocus = () => showRoute(route)
      button.onblur = () => highlight(null)
      button.onclick = () => view.onMessage(route.message.id)
    }
    if (shown.length <= 2 && !routes.length) element(root, 'p', 'hint', '定向发信后可查看流转路径')
    paint()
    if (animate && firstPaint) {
      const start = performance.now()
      function pulse(now) {
        const progress = (now - start) / 700
        paint(progress)
        if (progress < 1) frame = requestAnimationFrame(pulse)
      }
      frame = requestAnimationFrame(pulse)
    }
    firstPaint = false
  }
  const observer = new ResizeObserver(render)
  function cleanup() {
    cancelAnimationFrame(frame)
    observer.disconnect()
    root.remove()
    if (maps.get(container)?.cleanup === cleanup) maps.delete(container)
  }
  const view = {cleanup, root, signature, page, selectedId, onNode: options.onNode, onMessage: options.onMessage}
  maps.set(container, view)
  observer.observe(root)
  return cleanup
}
