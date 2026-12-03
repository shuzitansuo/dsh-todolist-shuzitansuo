/**
 * CalDAV 日程 → 本地任务。
 *
 * - 配置仅保存在本机 SQLite，密码不通过 API 回传；
 * - 每次同步拉取「昨天 → 未来 N 天」的事件；
 * - 用 UID 建映射，重复同步不会重复建任务；
 * - 用户删除导入任务后，映射保留，后续同步不会把它重新建回来。
 */

import { createCalDavClient } from './caldav.js'

const DEFAULT_DAYS = 14
const MIN_DAYS = 1
const MAX_DAYS = 60
const MAX_TITLE = 200

function pad2(value) {
  return String(value).padStart(2, '0')
}

function localDay(date = new Date()) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

function addDays(date, days) {
  const next = new Date(date.getFullYear(), date.getMonth(), date.getDate())
  next.setDate(next.getDate() + days)
  return next
}

function cleanText(value, max = 1000) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, max)
}

function normalizeUrl(value) {
  const text = String(value || '').trim().replace(/\/+$/, '')
  if (!text) return ''
  let url
  try {
    url = new URL(text)
  } catch {
    throw new Error('CalDAV 地址格式不正确')
  }
  if (!/^https?:$/.test(url.protocol)) throw new Error('CalDAV 地址必须是 http/https')
  return text
}

function normalizeDays(value) {
  const days = Math.round(Number(value))
  if (!Number.isFinite(days) || days < MIN_DAYS || days > MAX_DAYS) {
    throw new Error(`同步范围需在 ${MIN_DAYS}–${MAX_DAYS} 天之间`)
  }
  return days
}

function clockMinutes(value) {
  const match = String(value || '').trim().match(/^(\d{1,2}):(\d{2})$/)
  if (!match) return null
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (hour > 23 || minute > 59) return null
  return hour * 60 + minute
}

function estimateOf(minutes) {
  const value = Number(minutes) || 0
  if (value <= 0) return 1
  return Math.max(0.25, Math.min(24, Math.round(value / 15) / 4))
}

export function createCaldavSync(store, options = {}) {
  const clientFactory = typeof options.clientFactory === 'function'
    ? options.clientFactory
    : createCalDavClient
  let running = null

  const readConfig = () => ({
    url: String(store.getSetting('caldav_url') || '').trim(),
    user: String(store.getSetting('caldav_user') || '').trim(),
    password: String(store.getSetting('caldav_password') || ''),
    days: Math.min(MAX_DAYS, Math.max(MIN_DAYS, Number(store.getSetting('caldav_days')) || DEFAULT_DAYS)),
  })

  const status = () => {
    const config = readConfig()
    return {
      configured: Boolean(config.url && config.user && config.password),
      url: config.url,
      user: config.user,
      passwordSet: Boolean(config.password),
      days: config.days,
      lastSyncAt: store.getSetting('caldav_last_sync_at') || '',
      lastResult: store.getSetting('caldav_last_result') || '',
      lastError: store.getSetting('caldav_last_error') || '',
    }
  }

  const saveConfig = (input = {}) => {
    const url = normalizeUrl(input.url)
    const user = cleanText(input.user, 200)
    const days = normalizeDays(input.days === undefined ? readConfig().days : input.days)
    const password = input.password === undefined ? '' : String(input.password || '')
    if (url) store.setSetting('caldav_url', url)
    else store.setSetting('caldav_url', '')
    store.setSetting('caldav_user', user)
    store.setSetting('caldav_days', String(days))
    if (password) store.setSetting('caldav_password', password)
    else if (!url && !user) {
      store.setSetting('caldav_password', '')
      store.setSetting('caldav_last_sync_at', '')
      store.setSetting('caldav_last_result', '')
      store.setSetting('caldav_last_error', '')
    }
    return status()
  }

  const credentialsFor = (input = {}) => {
    const saved = readConfig()
    const url = normalizeUrl(input.url === undefined ? saved.url : input.url)
    const user = cleanText(input.user === undefined ? saved.user : input.user, 200)
    const password = input.password === undefined || input.password === '' ? saved.password : String(input.password)
    return { url, user, password, days: saved.days }
  }

  const test = async (input = {}) => {
    try {
      const conf = credentialsFor(input)
      if (!conf.url || !conf.user || !conf.password) {
        return { ok: false, error: '请填写 CalDAV 地址、用户名和密码' }
      }
      const client = clientFactory({ serverUrl: conf.url, username: conf.user, password: conf.password })
      const calendar = await client.discoverCalendar()
      const today = new Date()
      const { events } = await client.fetchEvents({
        from: addDays(today, 0),
        to: addDays(today, 7),
      })
      return {
        ok: true,
        calendar: calendar.name || calendar.href || '默认日历',
        upcoming: events.length,
        sample: events.slice(0, 5).map((item) => `${item.dateKey} ${item.startTime || '全天'} ${item.title}`),
      }
    } catch (error) {
      return { ok: false, error: error && error.message ? error.message : String(error) }
    }
  }

  const doSync = async () => {
    const conf = readConfig()
    if (!conf.url || !conf.user || !conf.password) throw new Error('还没有配置 CalDAV 地址 / 用户名 / 密码')
    const client = clientFactory({ serverUrl: conf.url, username: conf.user, password: conf.password })
    const today = new Date()
    const from = addDays(today, -1)
    const to = addDays(today, conf.days)
    const { calendar, events } = await client.fetchEvents({ from, to })
    const summary = {
      ok: true,
      calendar: calendar.name || calendar.href || '默认日历',
      scanned: events.length,
      created: 0,
      updated: 0,
      skipped: 0,
      failed: [],
    }
    for (const event of events) {
      const uid = cleanText(event.uid, 300)
      const title = cleanText(event.title, MAX_TITLE)
      if (!uid || !title) {
        summary.skipped += 1
        continue
      }
      const startTime = event.allDay ? null : clockMinutes(event.startTime)
      const estimate = estimateOf(event.minutes)
      const link = store.getCaldavLink(uid)
      if (link) {
        const task = store.get(link.taskId)
        if (!task) {
          // 用户删除过导入任务：不要因为下次同步又建回来。
          summary.skipped += 1
          continue
        }
        const changed = link.dateKey !== event.dateKey
          || (startTime === null ? task.startTime !== null : task.startTime !== startTime)
          || Math.abs(Number(task.estimate || 0) - estimate) > 0.001
        if (changed) {
          if (link.dateKey !== event.dateKey) store.setDeadline(task.id, event.dateKey)
          store.schedule(task.id, { estimate, startTime })
          store.upsertCaldavLink({ uid, taskId: task.id, dateKey: event.dateKey, title })
          summary.updated += 1
        } else {
          summary.skipped += 1
        }
        continue
      }
      try {
        const task = store.create({
          title,
          description: `来自 CalDAV 日程\nUID:${uid}`,
          priority: 3,
          deadline: event.dateKey,
          estimate,
          startTime,
          status: 'wait',
        })
        store.upsertCaldavLink({ uid, taskId: task.id, dateKey: event.dateKey, title })
        summary.created += 1
      } catch (error) {
        summary.failed.push(`${title}：${error && error.message ? error.message : String(error)}`)
      }
    }
    summary.lastAt = new Date().toISOString()
    summary.result = `新增 ${summary.created} · 更新 ${summary.updated} · 跳过 ${summary.skipped}`
    store.setSetting('caldav_last_sync_at', summary.lastAt)
    store.setSetting('caldav_last_result', summary.result)
    store.setSetting('caldav_last_error', summary.failed.length ? summary.failed[0] : '')
    return summary
  }

  const sync = async () => {
    if (running) return running
    running = doSync()
      .catch((error) => {
        const message = error && error.message ? error.message : String(error)
        store.setSetting('caldav_last_error', message)
        return { ok: false, error: message }
      })
      .finally(() => {
        running = null
      })
    return running
  }

  return { readConfig, status, saveConfig, test, sync }
}
