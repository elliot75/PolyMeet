import { Component, type ReactNode } from 'react';

// A failed optional module must not unmount the recorder or the rest of the workspace.
export class PanelBoundary extends Component<{ children: ReactNode; fallback: ReactNode }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}
