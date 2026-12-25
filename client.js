window.__ModuleLoader__.load({
  id: '@local/ruimember',
  factory(require) {
    const React = require('react')
    const { Fragment, useLayoutEffect, useRef, useState, useSyncExternalStore } = React
    const h = React.createElement

    const LOCALE_NS = 'ruimember'
    const PREDICT_PATH = '/plugins/ruimember/predict'
    const DISPLAYED_PATH = '/plugins/ruimember/displayed'
    const SETTLE_MS = 700
    const REQUEST_TIMEOUT_MS = 130_000

    const LOCALES = {
      en: {
        hint: 'Tab / Enter',
        announce: 'Suggested next message: {text} Press Tab or Enter to accept.',
      },
      zh: {
        hint: 'Tab / Enter',
        announce: '建议的下一条消息：{text} 按 Tab 或回车采纳。',
      },
      ja: {
        hint: 'Tab / Enter',
        announce: '次のメッセージの候補：{text} Tab キーまたは Enter キーで採用します。',
      },
      es: {
        hint: 'Tab / Enter',
        announce: 'Sugerencia del siguiente mensaje: {text} Pulsa Tab o Enter para aceptarla.',
      },
      fr: {
        hint: 'Tab / Enter',
        announce: 'Suggestion du prochain message : {text} Appuyez sur Tab ou Entrée pour l’accepter.',
      },
      de: {
        hint: 'Tab / Enter',
        announce: 'Vorschlag für die nächste Nachricht: {text} Mit Tab oder Eingabe übernehmen.',
      },
      ru: {
        hint: 'Tab / Enter',
        announce: 'Предложенное следующее сообщение: {text} Нажмите Tab или Enter, чтобы принять.',
      },
      pt: {
        hint: 'Tab / Enter',
        announce: 'Sugestão da próxima mensagem: {text} Pressione Tab ou Enter para aceitar.',
      },
    }

    const CSS = [
      '.dsh-cp-ghost {',
      '  position: absolute;',
      '  z-index: 2;',
      '  box-sizing: border-box;',
      '  display: flex;',
      '  align-items: flex-start;',
      '  gap: 8px;',
      '  margin: 0;',
      '  padding: 0;',
      '  font-family: inherit;',
      '  font-size: inherit;',
      '  line-height: inherit;',
      '  background: var(--dsw-specific-input-major, var(--dsw-alias-bg-layer-1));',
      '  pointer-events: none;',
      '  user-select: none;',
      '}',
      '.dsh-cp-text {',
      '  flex: 1 1 auto;',
      '  min-width: 0;',
      '  overflow: hidden;',
      '  white-space: nowrap;',
      '  text-overflow: ellipsis;',
      '  color: var(--dsw-alias-label-caption, var(--dsw-alias-label-secondary));',
      '  background-image: linear-gradient(90deg, var(--dsw-alias-label-caption, var(--dsw-alias-label-secondary)) 0%, var(--dsw-alias-brand-primary) 20%, var(--dsw-alias-state-success-primary) 38%, var(--dsw-alias-state-warn-primary) 56%, var(--dsw-alias-state-error-primary) 72%, var(--dsw-alias-brand-primary) 86%, var(--dsw-alias-label-caption, var(--dsw-alias-label-secondary)) 100%);',
      '  background-size: 300% 100%;',
      '  -webkit-background-clip: text;',
      '  background-clip: text;',
      '  color: transparent;',
      '  -webkit-text-fill-color: transparent;',
      '  animation: dsh-cp-flow 5s linear infinite;',
      '}',
      '@keyframes dsh-cp-flow {',
      '  0% { background-position: 0% 50%; }',
      '  100% { background-position: 300% 50%; }',
      '}',
      '@media (prefers-reduced-motion: reduce) {',
      '  .dsh-cp-text {',
      '    animation: none;',
      '    background-image: none;',
      '    color: var(--dsw-alias-label-caption, var(--dsw-alias-label-secondary));',
      '    -webkit-text-fill-color: currentColor;',
      '  }',
      '}',
      '.dsh-cp-kbd {',
      '  flex: none;',
      '  display: inline-flex;',
      '  align-items: center;',
      '  height: 18px;',
      '  margin-top: 3px;',
      '  padding: 0 5px;',
      '  border: 1px solid var(--dsw-alias-border-l2);',
      '  border-radius: 4px;',
      '  color: var(--dsw-alias-label-caption, var(--dsw-alias-label-secondary));',
      '  font-family: inherit;',
      '  font-size: 11px;',
      '  line-height: 1;',
      '  background: transparent;',
      '}',
      '.dsh-cp-sr {',
      '  position: absolute;',
      '  width: 1px;',
      '  height: 1px;',
      '  margin: -1px;',
      '  padding: 0;',
      '  overflow: hidden;',
      '  clip: rect(0, 0, 0, 0);',
      '  white-space: nowrap;',
      '  border: 0;',
      '}',
    ].join('\n')

    /**
     * Per-Session suggestion state for one mounted composer shell.
     * Predictions are requested only after a turn ends while the draft is empty.
     */
    class PredictionController {
      constructor({ ctx, sessionId, actx, conversation }) {
        this.ctx = ctx
        this.sessionId = sessionId
        this.actx = actx
        this.binding = ctx.sessions.binding(sessionId)
        this.session = this.binding.session
        this.input = conversation.input.for(actx)
        this.snapshot = { text: null }
        this.listeners = new Set()
        this.generation = 0
        this.timer = null
        this.abort = null
        this.disposed = false
        this.wasRunning = this.session.getSnapshot().running
        this.armed = false
        this.lastSuggestion = null
        this.inputIdle = isIdleComposer(this.input.state.getSnapshot())

        this.getSnapshot = () => this.snapshot
        this.subscribe = (listener) => {
          this.listeners.add(listener)
          return () => { this.listeners.delete(listener) }
        }
        this.onSession = () => this.handleSession()
        this.onInput = () => this.handleInput()
        this.unsubscribeSession = this.session.subscribe(this.onSession)
        this.unsubscribeInput = this.input.state.subscribe(this.onInput)
      }

      publish(text) {
        if (this.snapshot.text === text) return
        this.snapshot = { text }
        for (const listener of [...this.listeners]) listener()
      }

      cancel() {
        this.generation += 1
        if (this.timer !== null) {
          clearTimeout(this.timer)
          this.timer = null
        }
        if (this.abort !== null) {
          const controller = this.abort
          this.abort = null
          controller.abort()
        }
      }

      handleSession() {
        if (this.disposed) return
        const snapshot = this.session.getSnapshot()
        const running = snapshot.running
        const ended = this.wasRunning && !running
        this.wasRunning = running
        if (running) {
          this.armed = false
          this.lastSuggestion = null
          this.cancel()
          this.publish(null)
          return
        }
        if (!ended) return
        if (snapshot.removed || snapshot.blank) return
        if (snapshot.pendingSubmissions.length > 0) return
        this.armed = true
        this.lastSuggestion = null
        if (!isIdleComposer(this.input.state.getSnapshot())) return
        this.schedule()
      }

      handleInput() {
        if (this.disposed) return
        const state = this.input.state.getSnapshot()
        const idle = isIdleComposer(state)
        const wasIdle = this.inputIdle
        this.inputIdle = idle
        if (!idle) {
          this.cancel()
          this.publish(null)
          return
        }
        if (wasIdle) return
        if (!this.armed || this.session.getSnapshot().running) return
        if (this.snapshot.text !== null) return
        if (this.lastSuggestion !== null) {
          this.publish(this.lastSuggestion)
          return
        }
        if (this.timer === null && this.abort === null) this.schedule()
      }

      schedule() {
        this.cancel()
        const generation = this.generation
        this.timer = setTimeout(() => {
          this.timer = null
          if (generation !== this.generation || this.disposed) return
          void this.request(generation)
        }, SETTLE_MS)
      }

      async request(generation) {
        const snapshot = this.session.getSnapshot()
        const state = this.input.state.getSnapshot()
        if (this.disposed || snapshot.running || snapshot.removed || !isIdleComposer(state)) return

        const controller = new AbortController()
        this.abort = controller
        const deadline = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
        try {
          const response = await fetch(PREDICT_PATH, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId: this.sessionId }),
            credentials: 'same-origin',
            cache: 'no-store',
            signal: controller.signal,
          })
          if (!response.ok) return
          const result = await response.json()
          if (generation !== this.generation || this.disposed || controller.signal.aborted) return
          const latest = this.session.getSnapshot()
          if (latest.running || latest.removed || !isIdleComposer(this.input.state.getSnapshot())) return
          const text = typeof result?.suggestion === 'string' && result.suggestion.trim() !== ''
            ? result.suggestion.trim()
            : null
          if (text !== null) {
            this.lastSuggestion = text
            this.publish(text)
            void this.markDisplayed(text)
          }
        } catch (error) {
          if (!controller.signal.aborted && !this.disposed) {
            console.debug('[ruimember] request failed', error)
          }
        } finally {
          clearTimeout(deadline)
          if (this.abort === controller) this.abort = null
        }
      }

      canAccept() {
        if (this.disposed || this.snapshot.text === null) return false
        if (this.session.getSnapshot().running) return false
        return isIdleComposer(this.input.state.getSnapshot())
      }

      async markDisplayed(prediction) {
        try {
          await fetch(DISPLAYED_PATH, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId: this.sessionId, prediction }),
            credentials: 'same-origin',
            cache: 'no-store',
          })
        } catch (error) {
          if (!this.disposed) console.debug('[ruimember] displayed mark failed', error)
        }
      }

      accept() {
        if (!this.canAccept()) return false
        const text = this.snapshot.text
        this.lastSuggestion = text
        this.cancel()
        this.publish(null)
        this.input.setDraft(text)
        return true
      }

      dispose() {
        if (this.disposed) return
        this.disposed = true
        this.cancel()
        this.unsubscribeSession()
        this.unsubscribeInput()
        this.publish(null)
        this.listeners.clear()
      }
    }

    function isIdleComposer(state) {
      return state.draft === ''
        && state.phase === 'plain'
        && state.attachmentIds.length === 0
        && state.claim === undefined
        && state.queue.length === 0
    }

    /**
     * Ghost suggestion painted exactly over the host placeholder while the
     * composer draft is empty. The placeholder supplies the measured box so
     * docked and hero geometry stay aligned with the composer.
     */
    function PredictionOverlay({ controller, sessionId, t }) {
      const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot)
      const text = snapshot.text
      const ref = useRef(null)
      const [box, setBox] = useState(null)

      useLayoutEffect(() => {
        if (!text) {
          setBox(null)
          return
        }
        const node = ref.current
        if (node === null) return
        const card = node.closest('[data-composer-card]')
        if (card === null) return
        const placeholder = card.querySelector('[data-composer-placeholder]')
        if (placeholder === null) {
          setBox(null)
          return
        }
        let frames = 0
        const measure = () => {
          if (!node.isConnected) return
          const editor = card.querySelector('[contenteditable="true"]')
          const placeholderRect = placeholder.getBoundingClientRect()
          const cardRect = card.getBoundingClientRect()
          if (editor === null || placeholderRect.width <= 0 || placeholderRect.height <= 0) {
            setBox(prev => (prev === null ? prev : null))
            return
          }
          const next = {
            left: Math.round(placeholderRect.left - cardRect.left),
            top: Math.round(placeholderRect.top - cardRect.top),
            width: Math.round(placeholderRect.width),
            height: Math.round(placeholderRect.height),
          }
          setBox(prev => (
            prev !== null
            && prev.left === next.left
            && prev.top === next.top
            && prev.width === next.width
            && prev.height === next.height
          ) ? prev : next)
        }
        const schedule = () => {
          if (frames !== 0) return
          frames = requestAnimationFrame(() => {
            frames = 0
            measure()
          })
        }
        measure()
        const observer = new ResizeObserver(schedule)
        observer.observe(placeholder)
        observer.observe(card)
        window.addEventListener('resize', schedule)
        return () => {
          observer.disconnect()
          window.removeEventListener('resize', schedule)
          if (frames !== 0) cancelAnimationFrame(frames)
        }
      }, [text])

      const visible = text !== null && box !== null
      const style = box !== null
        ? { left: box.left, top: box.top, width: box.width, minHeight: box.height }
        : { left: 0, top: 0, visibility: 'hidden' }

      const announcement = text !== null ? t('announce', { text }) : ''
      return h(Fragment, null,
        h('style', null, CSS),
        h('div', {
          ref,
          className: 'dsh-cp-ghost',
          'data-dsh-ruimember': visible ? '' : undefined,
          'data-visible': visible ? '' : undefined,
          'data-session-id': sessionId,
          'aria-hidden': true,
          style,
        },
        text === null ? null : h('span', { className: 'dsh-cp-text' }, text),
        text === null ? null : h('kbd', { className: 'dsh-cp-kbd' }, t('hint'))),
        h('span', {
          className: 'dsh-cp-sr',
          role: 'status',
          'aria-live': 'polite',
        }, announcement),
      )
    }

    return {
      inject: ['slots', 'sessions', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(LOCALE_NS, LOCALES), 'ruimember: locale')

        const controllers = new Map()

        const controllerFor = (sessionId) => {
          const existing = controllers.get(sessionId)
          if (existing !== undefined && !existing.disposed) return existing
          const actx = ctx.sessions.scope(sessionId)
          const binding = ctx.sessions.binding(sessionId)
          const conversation = actx?.get('conversation')
          if (actx === undefined || binding === undefined || conversation === undefined) {
            throw new Error('ruimember: Session composer is unavailable')
          }
          const controller = new PredictionController({ ctx, sessionId, actx, conversation })
          controllers.set(sessionId, controller)
          binding.ctx.effect(() => () => {
            controller.dispose()
            if (controllers.get(sessionId) === controller) controllers.delete(sessionId)
          }, 'ruimember: controller')
          return controller
        }

        ctx.effect(() => () => {
          for (const controller of controllers.values()) controller.dispose()
          controllers.clear()
        }, 'ruimember: controllers')

        let swallowEnterRepeatUntil = 0
        const onKeyDown = (event) => {
          if (event.key === 'Enter' && event.repeat && !event.defaultPrevented
            && performance.now() < swallowEnterRepeatUntil) {
            event.preventDefault()
            event.stopPropagation()
            event.stopImmediatePropagation()
            return
          }
          if (event.defaultPrevented || (event.key !== 'Tab' && event.key !== 'Enter')) return
          if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return
          if (event.isComposing || event.keyCode === 229) return
          const target = event.target
          if (!(target instanceof Element)) return
          const editor = target.closest('[contenteditable="true"]')
          if (editor === null) return
          const card = editor.closest('[data-composer-card]')
          if (card === null) return
          const marker = card.querySelector('[data-dsh-ruimember][data-visible]')
          if (marker === null) return
          const sessionId = marker.getAttribute('data-session-id')
          const controller = sessionId === null ? undefined : controllers.get(sessionId)
          if (controller === undefined || !controller.canAccept()) return
          const triggers = ctx.get('inputTriggers')
          if (triggers !== undefined) {
            try {
              const triggerController = triggers.sessionOf(controller.actx)
              if (triggerController.menu.getSnapshot().open) return
            } catch {
              // An input-trigger controller that cannot resolve cannot have an open menu for this scope.
            }
          }
          event.preventDefault()
          event.stopPropagation()
          event.stopImmediatePropagation()
          if (event.key === 'Enter') swallowEnterRepeatUntil = performance.now() + 1_500
          controller.accept()
        }
        ctx.effect(() => {
          document.addEventListener('keydown', onKeyDown, true)
          return () => { document.removeEventListener('keydown', onKeyDown, true) }
        }, 'ruimember: accept shortcut')

        ctx.slots.inject('conversation.input.overlay', () => ctx.slots.register({
          name: 'conversation.input.overlay',
          id: 'ruimember',
          order: 9000,
          locale: LOCALE_NS,
          inject: (sessionId) => ({ controller: controllerFor(sessionId), sessionId }),
        }, PredictionOverlay))
      },
    }
  },
})
