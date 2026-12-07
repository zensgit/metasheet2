import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import type { App } from 'vue'
import ShellOrgChip from '../src/components/layout/ShellOrgChip.vue'
import type { OrgChipItem } from '../src/components/layout/shellOrgChipState'

const alpha: OrgChipItem = { orgId: 'alpha-id', name: 'Alpha 全称', shortName: 'Alpha' }
const beta: OrgChipItem = { orgId: 'beta-id', name: 'Beta 全称', shortName: null }
const gamma: OrgChipItem = { orgId: 'gamma-id', name: 'Gamma 全称', shortName: 'Gamma' }

interface ChipProps {
  items: OrgChipItem[]
  currentOrgId: string | null
  isPlatformAdmin: boolean
  switching?: boolean
  error?: string | null
}

const mounted: Array<{ app: App<Element>; container: HTMLDivElement }> = []

function mountChip(overrides: Partial<ChipProps> = {}) {
  const props: ChipProps = {
    items: [alpha, beta],
    currentOrgId: alpha.orgId,
    isPlatformAdmin: false,
    ...overrides,
  }
  const requestSwitch = vi.fn()
  const openSettings = vi.fn()
  const container = document.createElement('div')
  document.body.appendChild(container)
  const app = createApp({
    setup() {
      return () => h(ShellOrgChip, {
        ...props,
        onRequestSwitch: requestSwitch,
        onOpenSettings: openSettings,
      })
    },
  })
  app.mount(container)
  mounted.push({ app, container })
  return { container, requestSwitch, openSettings }
}

function q<T extends HTMLElement = HTMLElement>(container: HTMLElement, selector: string): T | null {
  return container.querySelector<T>(selector)
}

async function click(element: HTMLElement | null): Promise<void> {
  if (!element) throw new Error('Expected clickable element')
  element.click()
  await nextTick()
}

async function keydown(element: HTMLElement | Document, key: string): Promise<void> {
  element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  await nextTick()
}

function orgButtons(container: HTMLElement): HTMLButtonElement[] {
  return Array.from(container.querySelectorAll<HTMLButtonElement>('[data-org-id]'))
}

afterEach(() => {
  while (mounted.length) {
    const { app, container } = mounted.pop()!
    app.unmount()
    container.remove()
  }
  document.body.innerHTML = ''
})

describe('ShellOrgChip', () => {
  it('items 为空时不渲染任何元素', () => {
    const { container } = mountChip({ items: [], currentOrgId: null })
    expect(container.childElementCount).toBe(0)
    expect(q(container, '[data-testid="shell-org-chip"]')).toBeNull()
  })

  it('未选组织时显示选择企业并列出全部组织', async () => {
    const { container } = mountChip({ items: [alpha, beta], currentOrgId: null })
    const trigger = q<HTMLButtonElement>(container, '[data-testid="org-chip-trigger"]')
    expect(trigger?.textContent).toContain('选择企业')
    expect(trigger?.getAttribute('aria-haspopup')).toBe('menu')
    expect(trigger?.getAttribute('aria-expanded')).toBe('false')

    await click(trigger)
    expect(trigger?.getAttribute('aria-expanded')).toBe('true')
    expect(orgButtons(container).map((button) => button.textContent?.trim())).toEqual(['Alpha 全称', 'Beta 全称'])
  })

  it('currentOrgId 不在 items 里时按选择企业处理', () => {
    const { container } = mountChip({ currentOrgId: 'not-a-member' })
    expect(q(container, '[data-testid="org-chip-trigger"]')?.textContent).toContain('选择企业')
    expect(q(container, '[data-testid="org-chip-label"]')).toBeNull()
  })

  it('单组织已选定的非管理员只看到截断文本和全称 title', () => {
    const { container } = mountChip({ items: [alpha], currentOrgId: alpha.orgId })
    const label = q(container, '[data-testid="org-chip-label"]')
    expect(label?.textContent).toBe('Alpha')
    expect(label?.getAttribute('title')).toBe('Alpha 全称')
    expect(label?.querySelector('bdi')?.textContent).toBe('Alpha')
    expect(q(container, 'button')).toBeNull()
    expect(q(container, '.shell-org-chip__arrow')).toBeNull()
  })

  it('单组织已选定的管理员可从小下拉打开企业信息设置', async () => {
    const { container, openSettings } = mountChip({ items: [alpha], currentOrgId: alpha.orgId, isPlatformAdmin: true })
    await click(q(container, '[data-testid="org-chip-trigger"]'))
    expect(orgButtons(container)).toHaveLength(0)
    await click(q(container, '[data-testid="org-chip-settings"]'))
    expect(openSettings).toHaveBeenCalledTimes(1)
  })

  it('单组织无名称时仅管理员看到设置企业信息入口', async () => {
    const unnamed = { orgId: 'unnamed-id', name: null, shortName: null }
    const ordinary = mountChip({ items: [unnamed], currentOrgId: unnamed.orgId })
    expect(ordinary.container.childElementCount).toBe(0)

    const admin = mountChip({ items: [unnamed], currentOrgId: unnamed.orgId, isPlatformAdmin: true })
    await click(q(admin.container, '[data-testid="org-chip-settings-direct"]'))
    expect(admin.openSettings).toHaveBeenCalledTimes(1)
  })

  it('多组织已选定时当前项打勾且不可点，管理员另有设置项', async () => {
    const { container, requestSwitch, openSettings } = mountChip({ isPlatformAdmin: true })
    await click(q(container, '[data-testid="org-chip-trigger"]'))
    const current = orgButtons(container).find((button) => button.dataset.orgId === alpha.orgId)!
    expect(current.disabled).toBe(true)
    expect(current.getAttribute('aria-current')).toBe('true')
    expect(current.textContent).toContain('✓')
    await click(current)
    expect(q(container, '[data-testid="org-chip-confirm"]')).toBeNull()
    expect(requestSwitch).not.toHaveBeenCalled()

    await click(q(container, '[data-testid="org-chip-settings"]'))
    expect(openSettings).toHaveBeenCalledTimes(1)
  })

  it('多组织非管理员没有企业信息设置项', async () => {
    const { container } = mountChip()
    await click(q(container, '[data-testid="org-chip-trigger"]'))
    expect(q(container, '[data-testid="org-chip-settings"]')).toBeNull()
  })

  it('只有确认切换后才发 request-switch', async () => {
    const { container, requestSwitch } = mountChip()
    await click(q(container, '[data-testid="org-chip-trigger"]'))
    await click(orgButtons(container).find((button) => button.dataset.orgId === beta.orgId)!)
    expect(requestSwitch).not.toHaveBeenCalled()
    expect(q(container, '[data-testid="org-chip-confirm"]')?.textContent).toContain('切换到『Beta 全称』？页面将重新载入，未保存的内容会丢失。')

    await click(q(container, '[data-testid="org-chip-confirm-switch"]'))
    expect(requestSwitch).toHaveBeenCalledTimes(1)
    expect(requestSwitch).toHaveBeenCalledWith(beta.orgId)
  })

  it('取消确认框不发 request-switch，Esc 也不发', async () => {
    const { container, requestSwitch } = mountChip()
    await click(q(container, '[data-testid="org-chip-trigger"]'))
    await click(orgButtons(container).find((button) => button.dataset.orgId === beta.orgId)!)
    await click(q(container, '[data-testid="org-chip-cancel"]'))
    expect(requestSwitch).not.toHaveBeenCalled()
    expect(q(container, '[data-testid="org-chip-confirm"]')).toBeNull()

    await click(q(container, '[data-testid="org-chip-trigger"]'))
    await click(orgButtons(container).find((button) => button.dataset.orgId === beta.orgId)!)
    await keydown(document, 'Escape')
    expect(requestSwitch).not.toHaveBeenCalled()
    expect(q(container, '[data-testid="org-chip-confirm"]')).toBeNull()
  })

  it('支持 Enter 打开、上下键移动、Enter 选择和 Esc 关闭', async () => {
    const { container, requestSwitch } = mountChip({ items: [alpha, beta, gamma] })
    const trigger = q<HTMLButtonElement>(container, '[data-testid="org-chip-trigger"]')
    await keydown(trigger, 'Enter')
    expect(q(container, '[data-testid="org-chip-menu"]')).not.toBeNull()
    const enabledButtons = orgButtons(container).filter((button) => !button.disabled)
    expect(document.activeElement).toBe(enabledButtons[0])

    const menu = q(container, '[data-testid="org-chip-menu"]')
    await keydown(menu, 'ArrowDown')
    expect(document.activeElement).toBe(enabledButtons[1])
    await keydown(document.activeElement as HTMLElement, 'Enter')
    expect(q(container, '[data-testid="org-chip-confirm"]')).not.toBeNull()
    await keydown(document, 'Escape')
    expect(requestSwitch).not.toHaveBeenCalled()

    await keydown(trigger, 'Enter')
    expect(q(container, '[data-testid="org-chip-menu"]')).not.toBeNull()
    await keydown(document, 'Escape')
    expect(q(container, '[data-testid="org-chip-menu"]')).toBeNull()
    expect(trigger?.getAttribute('aria-expanded')).toBe('false')
  })

  it('点击外部关闭下拉', async () => {
    const { container } = mountChip()
    await click(q(container, '[data-testid="org-chip-trigger"]'))
    expect(q(container, '[data-testid="org-chip-menu"]')).not.toBeNull()
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    await nextTick()
    expect(q(container, '[data-testid="org-chip-menu"]')).toBeNull()
  })

  it('switching 禁用整个列表，error 在下拉内显示文本', async () => {
    const { container, requestSwitch, openSettings } = mountChip({
      isPlatformAdmin: true,
      switching: true,
      error: '切换失败，请重试',
    })
    await click(q(container, '[data-testid="org-chip-trigger"]'))
    const menuItems = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-menu-item]'))
    expect(menuItems.length).toBeGreaterThan(1)
    expect(menuItems.every((button) => button.disabled)).toBe(true)
    expect(q(container, '[role="alert"]')?.textContent).toBe('切换失败，请重试')
    await click(orgButtons(container).find((button) => button.dataset.orgId === beta.orgId)!)
    await click(q(container, '[data-testid="org-chip-settings"]'))
    expect(requestSwitch).not.toHaveBeenCalled()
    expect(openSettings).not.toHaveBeenCalled()
  })

  it('组织名称按文本安全显示在 bdi 中，不生成 img 元素', () => {
    const malicious = '<img src=x onerror=alert(1)>'
    const { container } = mountChip({
      items: [{ orgId: 'unsafe-id', name: malicious, shortName: null }],
      currentOrgId: 'unsafe-id',
    })
    const name = q(container, '[data-testid="org-chip-label"] bdi')
    expect(name?.textContent).toBe(malicious)
    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector('[onerror]')).toBeNull()
  })
})
