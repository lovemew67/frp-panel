package tui

import (
	tea "github.com/charmbracelet/bubbletea"
)

// Run starts the Bubble Tea program for Master Site TUI
func Run(opts Options) error {
	m := NewModel(opts)
	p := tea.NewProgram(m, tea.WithAltScreen())
	_, err := p.Run()
	return err
}
