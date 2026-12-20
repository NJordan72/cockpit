export interface WebPaneHandle {
  focus: () => void
  reload: () => void
  /** Focus and select the inline address bar, when this pane has one. */
  focusAddress?: () => void
}

/** Live web panes by pane id, so the chrome can give one the keyboard or reload it. */
export const webPanes = new Map<string, WebPaneHandle>()
