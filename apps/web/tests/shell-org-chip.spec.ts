import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, reactive } from 'vue'
import type { App } from 'vue'
import ShellOrgChip from '../src/components/layout/ShellOrgChip.vue'
import type { OrgChipItem } from '../src/components/layout/shellOrgChipState'
import type { AppLocale } from '../src/composables/useLocale'

const alpha: OrgChipItem = { orgId: 'alpha-id', name: 'Alpha 全称', shortName: 'Alpha' }
const beta: OrgChipItem = { orgId: 'beta-id', name: 'Beta 全称', shortName: null }
const gamma: OrgChipItem = { orgId: 'gamma-id', name: 'Gamma 全称', shortName: 'Gamma' }

interface ChipProps {
  items: OrgChipItem[]
  currentOrgId: string | null
  isPlatformAdmin: boolean
  switching?: boolean
  error?: string | null
  locale?: AppLocale
}

const mounted: Array<{ app: App<Element>; container: HTMLDivElement }> = []

async function flushUi(): Promise<void> {
  await nextTick()
  await Promise.resolve()
  await nextTick()
}

function mountChip(overrides: Partial<ChipProps> = {}) {
  const props = reactive<ChipProps>({
    items: [alpha, beta],
    currentOrgId: alpha.orgId,
    isPlatformAdmin: false,
    ...overrides,
  })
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
  async function setProps(next: Partial<ChipProps>): Promise<void> {
    Object.assign(props, next)
    await flushUi()
  }
  return { container, requestSwitch, openSettings, setProps }
}

function q<T extends HTMLElement = HTMLElement>(container: ParentNode, selector: string): T | null {
  return container.querySelector<T>(selector)
}

async function click(element: HTMLElement | null): Promise<void> {
  if (!element) throw new Error('Expected clickable element')
  element.click()
  await flushUi()
}

async function keydown(
  element: HTMLElement | Document,
  key: string,
  init: KeyboardEventInit = {},
): Promise<KeyboardEvent> {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
  element.dispatchEvent(event)
  await flushUi()
  return event
}

function orgButtons(container: HTMLElement): HTMLButtonElement[] {
  return Array.from(container.querySelectorAll<HTMLButtonElement>('[data-org-id]'))
}

async function openBetaConfirmation(container: HTMLElement): Promise<void> {
  await click(q(container, '[data-testid="org-chip-trigger"]'))
  await click(orgButtons(container).find((button) => button.dataset.orgId === beta.orgId)!)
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

  it('多组织显示当前简称和箭头，当前项不可选，管理员设置位于列表末尾', async () => {
    const { container, requestSwitch, openSettings } = mountChip({ isPlatformAdmin: true })
    const trigger = q(container, '[data-testid="org-chip-trigger"]')
    expect(trigger?.textContent).toContain('Alpha')
    expect(q(trigger!, '.shell-org-chip__arrow')?.textContent).toBe('▾')

    await click(trigger)
    const current = orgButtons(container).find((button) => button.dataset.orgId === alpha.orgId)!
    expect(current.disabled).toBe(false)
    expect(current.getAttribute('aria-disabled')).toBe('true')
    expect(current.getAttribute('aria-current')).toBe('true')
    expect(current.textContent).toContain('✓')
    await click(current)
    expect(q(document.body, '[data-testid="org-chip-confirm"]')).toBeNull()
    expect(requestSwitch).not.toHaveBeenCalled()

    const menuItems = Array.from(container.querySelectorAll('[data-menu-item]'))
    expect(menuItems[menuItems.length - 1]?.getAttribute('data-testid')).toBe('org-chip-settings')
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
    await openBetaConfirmation(container)
    expect(requestSwitch).not.toHaveBeenCalled()
    expect(q(document.body, '[data-testid="org-chip-confirm"]')?.textContent).toContain('切换到『Beta 全称』？页面将重新载入，未保存的内容会丢失。')

    await click(q(document.body, '[data-testid="org-chip-confirm-switch"]'))
    expect(requestSwitch).toHaveBeenCalledTimes(1)
    expect(requestSwitch).toHaveBeenCalledWith(beta.orgId)
  })

  it('双击切换只发一次 request-switch', async () => {
    const { container, requestSwitch } = mountChip()
    await openBetaConfirmation(container)
    const confirm = q<HTMLButtonElement>(document.body, '[data-testid="org-chip-confirm-switch"]')!
    confirm.click()
    confirm.click()
    await flushUi()
    expect(requestSwitch).toHaveBeenCalledTimes(1)
    expect(requestSwitch).toHaveBeenCalledWith(beta.orgId)
  })

  it.each([
    { label: '目标被移出 items', update: { items: [alpha, gamma] } },
    { label: '目标成为当前组织', update: { currentOrgId: beta.orgId } },
    { label: 'switching 变为 true', update: { switching: true } },
  ] satisfies Array<{ label: string; update: Partial<ChipProps> }>)('确认时按最新 props 拒绝：$label', async ({ update }) => {
    const { container, requestSwitch, setProps } = mountChip({ items: [alpha, beta, gamma] })
    await openBetaConfirmation(container)
    const confirm = q<HTMLButtonElement>(document.body, '[data-testid="org-chip-confirm-switch"]')!

    await setProps(update)
    expect(confirm.disabled).toBe(true)
    confirm.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()

    expect(requestSwitch).not.toHaveBeenCalled()
    expect(q(document.body, '[data-testid="org-chip-confirm"]')).toBeNull()
  })

  it('items 与 currentOrgId 同批更新时保留仍有效的 B 确认框', async () => {
    const { container, requestSwitch, setProps } = mountChip()
    await openBetaConfirmation(container)
    await setProps({ items: [beta, gamma], currentOrgId: gamma.orgId })

    const dialog = q(document.body, '[data-testid="org-chip-confirm"]')
    expect(dialog).not.toBeNull()
    expect(q<HTMLButtonElement>(document.body, '[data-testid="org-chip-confirm-switch"]')?.disabled).toBe(false)
    await click(q(document.body, '[data-testid="org-chip-confirm-switch"]'))
    expect(requestSwitch).toHaveBeenCalledTimes(1)
    expect(requestSwitch).toHaveBeenCalledWith(beta.orgId)
  })

  it('取消确认框不发 request-switch，Esc 也不发', async () => {
    const { container, requestSwitch } = mountChip()
    await openBetaConfirmation(container)
    await click(q(document.body, '[data-testid="org-chip-cancel"]'))
    expect(requestSwitch).not.toHaveBeenCalled()
    expect(q(document.body, '[data-testid="org-chip-confirm"]')).toBeNull()

    await openBetaConfirmation(container)
    await keydown(document, 'Escape')
    expect(requestSwitch).not.toHaveBeenCalled()
    expect(q(document.body, '[data-testid="org-chip-confirm"]')).toBeNull()
  })

  it('点击遮罩关闭确认框且不发 request-switch', async () => {
    const { container, requestSwitch } = mountChip()
    await openBetaConfirmation(container)
    await click(q(document.body, '[data-testid="org-chip-confirm-overlay"]'))
    expect(q(document.body, '[data-testid="org-chip-confirm"]')).toBeNull()
    expect(container.hasAttribute('inert')).toBe(false)
    expect(requestSwitch).not.toHaveBeenCalled()
  })

  it('模态 inert 背景，初始焦点在取消，Tab 循环，关闭后恢复背景与焦点', async () => {
    const { container } = mountChip()
    const backgroundButton = document.createElement('button')
    container.appendChild(backgroundButton)
    const trigger = q(container, '[data-testid="org-chip-trigger"]')
    await openBetaConfirmation(container)
    const dialog = q(document.body, '[data-testid="org-chip-confirm"]')
    const overlay = q(document.body, '[data-testid="org-chip-confirm-overlay"]')
    const cancel = q<HTMLButtonElement>(document.body, '[data-testid="org-chip-cancel"]')
    const confirm = q<HTMLButtonElement>(document.body, '[data-testid="org-chip-confirm-switch"]')
    expect(document.activeElement).toBe(cancel)
    expect(overlay?.parentElement).toBe(document.body)
    expect(container.hasAttribute('inert')).toBe(true)
    expect(overlay?.hasAttribute('inert')).toBe(false)

    const descriptionId = dialog?.getAttribute('aria-describedby')
    expect(descriptionId).toBeTruthy()
    expect(document.getElementById(descriptionId!)?.textContent).toContain('页面将重新载入，未保存的内容会丢失')

    await keydown(cancel, 'Tab', { shiftKey: true })
    expect(document.activeElement).toBe(confirm)
    await keydown(confirm, 'Tab')
    expect(document.activeElement).toBe(cancel)
    await keydown(document, 'Escape')
    expect(container.hasAttribute('inert')).toBe(false)
    expect(document.activeElement).toBe(trigger)
  })

  it('点组织项后同一轮卸载组件不会留下任何 inert', async () => {
    const visible = reactive({ value: true })
    const container = document.createElement('div')
    document.body.appendChild(container)
    const app = createApp({
      setup() {
        return () => visible.value ? h(ShellOrgChip, {
          items: [alpha, beta],
          currentOrgId: alpha.orgId,
          isPlatformAdmin: false,
        }) : null
      },
    })
    app.mount(container)
    mounted.push({ app, container })

    await click(q(container, '[data-testid="org-chip-trigger"]'))
    const target = orgButtons(container).find((button) => button.dataset.orgId === beta.orgId)!
    target.click()
    visible.value = false
    await flushUi()

    expect(Array.from(document.body.children).every((element) => !element.hasAttribute('inert'))).toBe(true)
  })

  it('确认框打开后新增的 body 元素也 inert，关闭后恢复', async () => {
    const { container } = mountChip()
    await openBetaConfirmation(container)
    const lateButton = document.createElement('button')
    document.body.appendChild(lateButton)
    await flushUi()
    expect(lateButton.hasAttribute('inert')).toBe(true)

    await click(q(document.body, '[data-testid="org-chip-cancel"]'))
    expect(lateButton.hasAttribute('inert')).toBe(false)
    lateButton.remove()
  })

  it('items 清空后不吞 Escape，恢复 items 也不复活旧确认框', async () => {
    const { container, setProps } = mountChip()
    await openBetaConfirmation(container)
    await setProps({ items: [], currentOrgId: null })
    expect(container.childElementCount).toBe(0)
    expect(q(document.body, '[data-testid="org-chip-confirm"]')).toBeNull()

    const event = await keydown(document, 'Escape')
    expect(event.defaultPrevented).toBe(false)
    await setProps({ items: [alpha, beta], currentOrgId: alpha.orgId })
    expect(q(document.body, '[data-testid="org-chip-confirm"]')).toBeNull()
  })

  it('支持 Enter 打开、上下键移动、Enter 选择和 Esc 关闭', async () => {
    const { container, requestSwitch } = mountChip({ items: [alpha, beta, gamma] })
    const trigger = q<HTMLButtonElement>(container, '[data-testid="org-chip-trigger"]')
    await keydown(trigger, 'Enter')
    expect(q(container, '[data-testid="org-chip-menu"]')).not.toBeNull()
    const availableButtons = orgButtons(container).filter((button) => button.getAttribute('aria-disabled') !== 'true')
    expect(document.activeElement).toBe(availableButtons[0])

    await keydown(document.activeElement as HTMLElement, 'ArrowDown')
    expect(document.activeElement).toBe(availableButtons[1])
    await keydown(document.activeElement as HTMLElement, 'Enter')
    expect(q(document.body, '[data-testid="org-chip-confirm"]')).not.toBeNull()
    await keydown(document, 'Escape')
    expect(requestSwitch).not.toHaveBeenCalled()

    await keydown(trigger, 'Enter')
    expect(q(container, '[data-testid="org-chip-menu"]')).not.toBeNull()
    await keydown(document, 'Escape')
    expect(q(container, '[data-testid="org-chip-menu"]')).toBeNull()
    expect(trigger?.getAttribute('aria-expanded')).toBe('false')
  })

  it('点击打开后焦点进入有名称的菜单，方向键从焦点项导航，Tab 离开关闭', async () => {
    const { container } = mountChip({ isPlatformAdmin: true })
    const trigger = q<HTMLButtonElement>(container, '[data-testid="org-chip-trigger"]')
    await click(trigger)
    const menu = q(container, '[data-testid="org-chip-menu"]')
    const items = orgButtons(container)
    expect(menu?.getAttribute('aria-labelledby')).toBe(trigger?.id)
    expect(document.activeElement).toBe(items.find((button) => button.dataset.orgId === beta.orgId))

    await keydown(document.activeElement as HTMLElement, 'ArrowUp')
    expect(document.activeElement).toBe(items[0])
    await keydown(document.activeElement as HTMLElement, 'ArrowDown')
    expect(document.activeElement).toBe(items[1])
    await keydown(document.activeElement as HTMLElement, 'Home')
    expect(document.activeElement).toBe(items[0])
    await keydown(document.activeElement as HTMLElement, 'End')
    expect(document.activeElement).toBe(q(container, '[data-testid="org-chip-settings"]'))
    await keydown(document.activeElement as HTMLElement, 'Tab')
    expect(q(container, '[data-testid="org-chip-menu"]')).toBeNull()
  })

  it('菜单聚焦项消失后清理该项并聚焦剩余第一个可用项', async () => {
    const { container, setProps } = mountChip()
    await click(q(container, '[data-testid="org-chip-trigger"]'))
    expect(document.activeElement).toBe(orgButtons(container).find((button) => button.dataset.orgId === beta.orgId))

    await setProps({ items: [alpha, gamma] })
    expect(q(container, '[data-testid="org-chip-menu"]')).not.toBeNull()
    expect(orgButtons(container).map((button) => button.dataset.orgId)).toEqual([alpha.orgId, gamma.orgId])
    expect(document.activeElement).toBe(orgButtons(container).find((button) => button.dataset.orgId === gamma.orgId))
  })

  it('菜单没有可用项时关闭并把焦点还给触发按钮', async () => {
    const { container, setProps } = mountChip()
    const trigger = q(container, '[data-testid="org-chip-trigger"]')
    await click(trigger)
    expect(q(container, '[data-testid="org-chip-menu"]')).not.toBeNull()

    await setProps({ switching: true })
    expect(q(container, '[data-testid="org-chip-menu"]')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('空格打开菜单并聚焦第一个可用项', async () => {
    const { container } = mountChip({ currentOrgId: null })
    await keydown(q(container, '[data-testid="org-chip-trigger"]'), ' ')
    expect(document.activeElement).toBe(orgButtons(container)[0])
  })

  it('点击外部关闭下拉', async () => {
    const { container } = mountChip()
    await click(q(container, '[data-testid="org-chip-trigger"]'))
    expect(q(container, '[data-testid="org-chip-menu"]')).not.toBeNull()
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    await flushUi()
    expect(q(container, '[data-testid="org-chip-menu"]')).toBeNull()
  })

  it('switching 将整个列表标为禁用，error 在下拉内显示文本', async () => {
    const { container } = mountChip({
      isPlatformAdmin: true,
      switching: true,
      error: '切换失败，请重试',
    })
    await click(q(container, '[data-testid="org-chip-trigger"]'))
    const menuItems = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-menu-item]'))
    expect(menuItems.length).toBeGreaterThan(1)
    expect(menuItems.every((button) => button.getAttribute('aria-disabled') === 'true')).toBe(true)
    expect(q(container, '[role="alert"]')?.textContent).toBe('切换失败，请重试')
  })

  it('确认后先关对话框和下拉，延迟拒绝只显示一条可见 alert，不抢焦点，仍可重试', async () => {
    const refused = 'The enterprise switch was refused. Try again.'
    const { container, requestSwitch, setProps } = mountChip()
    const trigger = q<HTMLButtonElement>(container, '[data-testid="org-chip-trigger"]')!
    const outside = document.createElement('button')
    document.body.appendChild(outside)
    await openBetaConfirmation(container)
    await click(q(document.body, '[data-testid="org-chip-confirm-switch"]'))
    expect(requestSwitch).toHaveBeenCalledTimes(1)
    expect(requestSwitch).toHaveBeenCalledWith(beta.orgId)
    expect(q(document.body, '[data-testid="org-chip-confirm"]')).toBeNull()
    expect(q(container, '[data-testid="org-chip-menu"]')).toBeNull()
    expect(document.activeElement).toBe(trigger)

    outside.focus()
    await setProps({ switching: true })
    await setProps({ error: refused })
    const alerts = Array.from(container.querySelectorAll<HTMLElement>('[role="alert"]'))
    const alert = alerts[0]
    expect(alerts).toHaveLength(1)
    expect(alert?.textContent).toBe(refused)
    expect(alert?.hidden).toBe(false)
    expect(alert?.closest('[hidden]')).toBeNull()
    expect(q(container, '[role="menu"]')).toBeNull()
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(outside)

    await setProps({ switching: false })
    await click(trigger)
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1)
    expect(container.querySelector('[role="alert"]')).toBe(alert)
    await click(orgButtons(container).find((button) => button.dataset.orgId === beta.orgId)!)
    await click(q(document.body, '[data-testid="org-chip-confirm-switch"]'))
    expect(requestSwitch).toHaveBeenCalledTimes(2)
    expect(requestSwitch).toHaveBeenLastCalledWith(beta.orgId)
  })

  it('switching 时点击组织项不弹确认框', async () => {
    const { container, requestSwitch } = mountChip({ switching: true })
    await click(q(container, '[data-testid="org-chip-trigger"]'))
    await click(orgButtons(container).find((button) => button.dataset.orgId === beta.orgId)!)
    expect(q(document.body, '[data-testid="org-chip-confirm"]')).toBeNull()
    expect(requestSwitch).not.toHaveBeenCalled()
  })

  it('switching 时点击企业信息设置不发 open-settings', async () => {
    const { container, openSettings } = mountChip({ switching: true, isPlatformAdmin: true })
    await click(q(container, '[data-testid="org-chip-trigger"]'))
    await click(q(container, '[data-testid="org-chip-settings"]'))
    expect(openSettings).not.toHaveBeenCalled()
  })

  it('选择企业状态选择组织并确认后发出正确 orgId', async () => {
    const { container, requestSwitch } = mountChip({ currentOrgId: null })
    await click(q(container, '[data-testid="org-chip-trigger"]'))
    await click(orgButtons(container).find((button) => button.dataset.orgId === beta.orgId)!)
    await click(q(document.body, '[data-testid="org-chip-confirm-switch"]'))
    expect(requestSwitch).toHaveBeenCalledTimes(1)
    expect(requestSwitch).toHaveBeenCalledWith(beta.orgId)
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

  it.each([
    { label: '默认', locale: undefined, setup: '设置企业信息', select: '选择企业', settings: '企业信息设置' },
    { label: 'zh-CN', locale: 'zh-CN' as const, setup: '设置企业信息', select: '选择企业', settings: '企业信息设置' },
    { label: 'en', locale: 'en' as const, setup: 'Set up enterprise profile', select: 'Select an enterprise', settings: 'Enterprise profile settings' },
  ] satisfies Array<{ label: string; locale?: AppLocale; setup: string; select: string; settings: string }>)(
    '设置与选择文案跟随 locale：$label',
    async ({ locale, setup, select, settings }) => {
      const unnamed = { orgId: 'unnamed-id', name: null, shortName: null }
      const direct = mountChip({
        locale,
        items: [unnamed],
        currentOrgId: unnamed.orgId,
        isPlatformAdmin: true,
      })
      expect(q(direct.container, '[data-testid="org-chip-settings-direct"]')?.textContent?.trim()).toBe(setup)

      const selector = mountChip({ locale, currentOrgId: null })
      expect(q(selector.container, '[data-testid="org-chip-trigger"] bdi')?.textContent).toBe(select)

      const menu = mountChip({ locale, isPlatformAdmin: true })
      await click(q(menu.container, '[data-testid="org-chip-trigger"]'))
      expect(q(menu.container, '[data-testid="org-chip-settings"]')?.textContent?.trim()).toBe(settings)
    },
  )

  it('打开确认框后切换 locale 只改对话框文案，焦点仍在取消，确认只发出原来的 orgId', async () => {
    const { container, requestSwitch, setProps } = mountChip({ locale: 'zh-CN' })
    await openBetaConfirmation(container)
    const dialog = q(document.body, '[data-testid="org-chip-confirm"]')!
    const cancel = q<HTMLButtonElement>(document.body, '[data-testid="org-chip-cancel"]')!
    const confirm = q<HTMLButtonElement>(document.body, '[data-testid="org-chip-confirm-switch"]')!
    expect(document.activeElement).toBe(cancel)
    expect(q(dialog, 'bdi')?.textContent).toBe('Beta 全称')
    expect(dialog.textContent).toContain('切换到『Beta 全称』？页面将重新载入，未保存的内容会丢失。')

    await setProps({ locale: 'en' })
    expect(q(dialog, 'h2')?.textContent?.trim()).toBe('Switch enterprise')
    expect(dialog.textContent).toContain('Switch to "Beta 全称"? The page will reload, and unsaved changes will be lost.')
    expect(cancel.textContent?.trim()).toBe('Cancel')
    expect(confirm.textContent?.trim()).toBe('Switch')
    expect(q(dialog, 'bdi')?.textContent).toBe('Beta 全称')
    expect(document.activeElement).toBe(cancel)

    await click(confirm)
    expect(requestSwitch).toHaveBeenCalledTimes(1)
    expect(requestSwitch).toHaveBeenCalledWith(beta.orgId)
  })

  const pngLogo = 'data:image/png;base64,AAAA'
  const jpegLogo = 'data:image/jpeg;base64,BBBB'
  const jpgLogo = ' data:image/jpeg;base64,CCCC '

  function expectNoLogoRequest(container: ParentNode): void {
    const images = Array.from(container.querySelectorAll('img'))
    expect(images.every((image) => image.getAttribute('src')?.startsWith('data:image/'))).toBe(true)
    expect(images.every((image) => image.getAttribute('alt') === '')).toBe(true)
  }

  it('当前企业的数据 URL 标志显示在现有名称旁边，装饰性 alt 为空', () => {
    const { container } = mountChip({
      items: [{ ...alpha, logo: pngLogo }],
      currentOrgId: alpha.orgId,
    })
    const label = q(container, '[data-testid="org-chip-label"]')
    const logo = q<HTMLImageElement>(label!, '[data-testid="org-chip-logo"]')
    expect(label?.textContent).toBe('Alpha')
    expect(label?.querySelector('bdi')?.textContent).toBe('Alpha')
    expect(logo?.getAttribute('src')).toBe(pngLogo)
    expect(logo?.getAttribute('alt')).toBe('')
    expect(logo?.getAttribute('draggable')).toBe('false')
    expectNoLogoRequest(container)
  })

  it('缺失、空白或非图片数据 URL 的标志不生成 img，也不改名称文本', () => {
    const blanks = [undefined, null, '', '   ', 'not-a-data-url', 'data:image/svg+xml,svg', 'data:text/plain,hi']
    for (const logo of blanks) {
      const { container } = mountChip({
        items: [{ ...alpha, logo }],
        currentOrgId: alpha.orgId,
      })
      expect(q(container, '[data-testid="org-chip-label"]')?.textContent).toBe('Alpha')
      expect(container.querySelector('img')).toBeNull()
    }
  })

  it('多组织在触发器显示当前标志，菜单行只显示各自的数据 URL 标志', async () => {
    const gammaPlain: OrgChipItem = { ...gamma, logo: 'not-a-data-url' }
    const { container, requestSwitch, setProps } = mountChip({
      items: [{ ...alpha, logo: pngLogo }, { ...beta, logo: jpegLogo }, gammaPlain],
      currentOrgId: alpha.orgId,
      isPlatformAdmin: true,
    })
    const trigger = q(container, '[data-testid="org-chip-trigger"]')
    expect(q<HTMLImageElement>(trigger!, '[data-testid="org-chip-logo"]')?.getAttribute('src')).toBe(pngLogo)
    expect(trigger?.querySelector('bdi')?.textContent).toBe('Alpha')

    await click(trigger)
    const rows = orgButtons(container)
    expect(rows.map((button) => button.querySelector('img')?.getAttribute('src') ?? null)).toEqual([
      pngLogo,
      jpegLogo,
      null,
    ])
    expect(rows.every((button) => (button.querySelector('img')?.getAttribute('alt') ?? '') === '')).toBe(true)
    expect(q(container, '[data-testid="org-chip-settings"]')?.querySelector('img')).toBeNull()
    const current = rows.find((button) => button.dataset.orgId === alpha.orgId)!
    expect(current.getAttribute('aria-current')).toBe('true')
    expect(current.getAttribute('aria-disabled')).toBe('true')
    current.querySelector('img')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(q(document.body, '[data-testid="org-chip-confirm"]')).toBeNull()
    expect(requestSwitch).not.toHaveBeenCalled()

    await setProps({ currentOrgId: beta.orgId })
    expect(q<HTMLImageElement>(container, '[data-testid="org-chip-logo"]')?.getAttribute('src')).toBe(jpegLogo)
    expectNoLogoRequest(container)
  })

  it('未选企业时触发器没有当前标志，菜单行仍显示已有数据 URL', async () => {
    const { container } = mountChip({
      items: [{ ...alpha, logo: ` ${jpgLogo.trim()} ` }, { ...beta, logo: null }],
      currentOrgId: null,
    })
    expect(q(container, '[data-testid="org-chip-logo"]')).toBeNull()
    await click(q(container, '[data-testid="org-chip-trigger"]'))
    const rows = orgButtons(container)
    expect(rows[0]?.querySelector('img')?.getAttribute('src')).toBe(jpgLogo.trim())
    expect(rows[1]?.querySelector('img')).toBeNull()
    expect(rows.map((button) => button.textContent?.trim())).toEqual(['Alpha 全称', 'Beta 全称'])
  })

  it('带标志时键盘仍在菜单按钮间移动，标志本身不能成为焦点', async () => {
    const { container, requestSwitch } = mountChip({
      items: [{ ...alpha, logo: pngLogo }, { ...beta, logo: jpegLogo }, gamma],
      isPlatformAdmin: true,
    })
    const trigger = q<HTMLButtonElement>(container, '[data-testid="org-chip-trigger"]')
    await click(trigger)
    const items = orgButtons(container)
    expect(document.activeElement).toBe(items.find((button) => button.dataset.orgId === beta.orgId))
    expect(document.activeElement?.querySelector('img')?.getAttribute('src')).toBe(jpegLogo)

    await keydown(document.activeElement as HTMLElement, 'ArrowUp')
    expect(document.activeElement).toBe(items[0])
    await keydown(document.activeElement as HTMLElement, 'Home')
    expect(document.activeElement).toBe(items[0])
    await keydown(document.activeElement as HTMLElement, 'End')
    const settings = q<HTMLButtonElement>(container, '[data-testid="org-chip-settings"]')
    expect(document.activeElement).toBe(settings)
    expect(settings?.querySelector('img')).toBeNull()
    await keydown(document.activeElement as HTMLElement, 'Enter')
    expect(requestSwitch).not.toHaveBeenCalled()
    expect(q(container, '[data-testid="org-chip-menu"]')).toBeNull()
  })

  it('名称里的标记仍按文本显示，非法标志值不会变成 img', () => {
    const malicious = '<img src=x onerror=alert(1)>'
    const { container } = mountChip({
      items: [{ orgId: 'unsafe-id', name: malicious, shortName: null, logo: malicious }],
      currentOrgId: 'unsafe-id',
    })
    expect(q(container, '[data-testid="org-chip-label"] bdi')?.textContent).toBe(malicious)
    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector('[onerror]')).toBeNull()
  })

  it('展示标志时不发起请求', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected request'))
    try {
      const { container } = mountChip({
        items: [{ ...alpha, logo: pngLogo }, { ...beta, logo: 'not-a-data-url' }],
        currentOrgId: alpha.orgId,
      })
      expect(q(container, '[data-testid="org-chip-logo"]')?.getAttribute('src')).toBe(pngLogo)
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(container.innerHTML).not.toContain('not-a-data-url')
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('distinguishes same-name keyboard choices in the menu and in each confirmation', async () => {
    const items = [alpha, beta].map(item => ({ ...item, name: '同名企业' }))
    const { container, requestSwitch } = mountChip({ items, currentOrgId: null })
    const trigger = q<HTMLButtonElement>(container, '[data-testid="org-chip-trigger"]')!
    const labels = ['同名企业 (alpha-id)', '同名企业 (beta-id)']
    await keydown(trigger, 'ArrowDown')
    const buttons = orgButtons(container)
    expect(buttons.map(b => b.querySelector('bdi')?.textContent)).toEqual(labels)
    await keydown(buttons[0]!, 'Enter')
    expect(q(document.body, '[data-testid="org-chip-confirm"] bdi')?.textContent).toBe(labels[0])
    await keydown(document, 'Escape')
    expect(requestSwitch).not.toHaveBeenCalled()
    await keydown(trigger, 'ArrowDown')
    await keydown(orgButtons(container)[0]!, 'ArrowDown')
    expect(document.activeElement).toBe(orgButtons(container)[1])
    await keydown(orgButtons(container)[1]!, 'Enter')
    expect(q(document.body, '[data-testid="org-chip-confirm"] bdi')?.textContent).toBe(labels[1])
    await click(q(document.body, '[data-testid="org-chip-confirm-switch"]'))
    expect(requestSwitch.mock.calls).toEqual([[beta.orgId]])
  })

  it('distinguishes a name matching a raw ID and refreshes a pending label after a rename', async () => {
    const items = [{ ...alpha, name: beta.orgId }, { ...beta, name: null, shortName: null }]
    const { container, requestSwitch, setProps } = mountChip({ items, currentOrgId: null })
    await click(q(container, '[data-testid="org-chip-trigger"]'))
    const buttons = orgButtons(container)
    expect(buttons.map(b => b.querySelector('bdi')?.textContent)).toEqual(['beta-id (alpha-id)', 'beta-id'])
    await click(buttons[0]!)
    const label = () => q(document.body, '[data-testid="org-chip-confirm"] bdi')?.textContent
    expect(label()).toBe('beta-id (alpha-id)')
    await setProps({ items: [alpha, beta] })
    expect(label()).toBe(alpha.name)
    await click(q(document.body, '[data-testid="org-chip-confirm-switch"]'))
    expect(requestSwitch.mock.calls).toEqual([[alpha.orgId]])
  })
})
