// Entry point. The page runs in the Even app's WebView on the phone: its HTML is the phone
// screen (pairing and status), and the SDK bridge draws on the glasses.

import { AudioInputSource, waitForEvenAppBridge, type EvenAppBridge } from '@evenrealities/even_hub_sdk'
import { GlassesApp } from './app'
import { GlassesDisplay, toInput, type Display } from './glasses'
import { HubClient, redeemPairing } from './hub'
import { Recorder } from './recorder'
import { bridgeStore, loadPairing, parsePairingLink, savePairing, type Store } from './settings'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T

function say(id: string, text: string, bad = false): void {
  const el = $(id)
  el.textContent = text
  el.classList.toggle('bad', bad)
}

async function boot(): Promise<void> {
  $('origin').textContent = location.origin
  const bridge: EvenAppBridge = await waitForEvenAppBridge()
  const store = bridgeStore(bridge)
  const display = new GlassesDisplay(bridge)
  // ?debug=1: every screen's text in the console too (the simulator's automation reads it)
  const debug = new URLSearchParams(location.search).has('debug')
  const shown: Display = debug
    ? { show: async (v) => { await display.show(v); console.log('ATHENA_VIEW ' + JSON.stringify(v)) } }
    : display

  // ?pair=<odysseus-pair link>: pair from a link (dev, the simulator, a QR'd dev URL).
  const linkParam = new URLSearchParams(location.search).get('pair')
  if (linkParam) await pair(store, linkParam).catch((e) => console.warn('pair from URL failed:', (e as Error).message))

  const pairing = await loadPairing(store)
  const hub = pairing ? new HubClient(pairing.hubUrl, pairing.token) : null
  showPairing(pairing?.hubUrl ?? null)

  let app: GlassesApp
  const recorder = hub
    ? new Recorder(hub, {
        open: () => display.serial(() => bridge.audioControl(true, AudioInputSource.Glasses)),
        close: async () => {
          await display.serial(() => bridge.audioControl(false))
        },
      }, { onStatus: () => app?.onRecStatus() })
    : null

  app = new GlassesApp({
    display: shown,
    hub,
    recorder,
    origin: location.origin,
    exit: () => void display.serial(() => bridge.shutDownPageContainer(1)),
  })

  bridge.onEvenHubEvent((ev) => {
    const input = toInput(ev)
    if (input) void app.handle(input)
  })
  await app.start()
  setInterval(() => void app.tick(), 30_000)

  $('pair-btn').addEventListener('click', async () => {
    const link = ($('pair-link') as HTMLInputElement).value
    say('pair-msg', 'Pairing…')
    try {
      await pair(store, link)
      say('pair-msg', 'Paired. Restarting…')
      location.replace(location.pathname)
    } catch (e) {
      say('pair-msg', (e as Error).message, true)
    }
  })
  $('test-btn').addEventListener('click', async () => {
    if (!hub) return say('test-msg', 'Not paired yet.', true)
    say('test-msg', 'Testing…')
    try {
      await hub.health()
      say('test-msg', 'Odysseus and Athena answer.')
    } catch (e) {
      say('test-msg', (e as Error).message, true)
    }
  })
  $('unpair-btn').addEventListener('click', async () => {
    await savePairing(store, null)
    location.replace(location.pathname)
  })
}

async function pair(store: Store, text: string): Promise<void> {
  const link = parsePairingLink(text)
  if (!link) throw new Error('Paste the whole pairing link (it starts with odysseus-pair:v1?).')
  const token = await redeemPairing(link.url, link.code)
  await savePairing(store, { hubUrl: link.url, token })
}

function showPairing(hubUrl: string | null): void {
  $('paired').textContent = hubUrl ? `Paired with ${hubUrl}` : 'Not paired'
  $('paired-box').hidden = !hubUrl
}

boot().catch((e) => {
  console.error('boot failed', e)
  say('pair-msg', `Couldn't start: ${(e as Error).message}`, true)
})
