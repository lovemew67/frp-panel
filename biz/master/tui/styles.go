package tui

import (
	"github.com/charmbracelet/lipgloss"
)

var (
	// Colors
	ColorPrimary   = lipgloss.Color("#7D56F4")
	ColorSecondary = lipgloss.Color("#00D2FF")
	ColorSuccess   = lipgloss.Color("#00E676")
	ColorDanger    = lipgloss.Color("#FF5252")
	ColorWarning   = lipgloss.Color("#FFD600")
	ColorMuted     = lipgloss.Color("#666666")
	ColorHighlight = lipgloss.Color("#FFFFFF")
	ColorBgSubtle  = lipgloss.Color("#1E1E2E")
	ColorBorder    = lipgloss.Color("#44475A")

	// Header Styles
	HeaderStyle = lipgloss.NewStyle().
			Bold(true).
			Foreground(lipgloss.Color("#FFFFFF")).
			Background(ColorPrimary).
			Padding(0, 1)

	MasterURLStyle = lipgloss.NewStyle().
			Foreground(ColorSecondary).
			Background(lipgloss.Color("#282A36")).
			Padding(0, 1)

	// Tab Styles
	ActiveTabStyle = lipgloss.NewStyle().
			Bold(true).
			Foreground(lipgloss.Color("#FFFFFF")).
			Background(lipgloss.Color("#6272A4")).
			Padding(0, 2)

	InactiveTabStyle = lipgloss.NewStyle().
				Foreground(lipgloss.Color("#BBBBBB")).
				Background(lipgloss.Color("#21222C")).
				Padding(0, 2)

	TabBarGapStyle = lipgloss.NewStyle().
			Foreground(ColorBorder)

	// Status Badges
	BadgeOnline = lipgloss.NewStyle().
			Bold(true).
			Foreground(ColorSuccess).
			Render("● Online")

	BadgeOffline = lipgloss.NewStyle().
			Foreground(ColorDanger).
			Render("○ Offline")

	BadgeError = lipgloss.NewStyle().
			Foreground(ColorWarning).
			Render("▲ Error")

	BadgeRunning = lipgloss.NewStyle().
			Foreground(ColorSuccess).
			Render("✔ Running")

	BadgeStopped = lipgloss.NewStyle().
			Foreground(ColorMuted).
			Render("✖ Stopped")

	// Modal / Card Styles
	ModalBoxStyle = lipgloss.NewStyle().
			Border(lipgloss.RoundedBorder()).
			BorderForeground(ColorPrimary).
			Padding(1, 2).
			Background(lipgloss.Color("#181825"))

	ModalTitleStyle = lipgloss.NewStyle().
			Bold(true).
			Foreground(ColorSecondary).
			MarginBottom(1)

	// Key / Value in Details
	KeyStyle = lipgloss.NewStyle().
			Bold(true).
			Foreground(lipgloss.Color("#BD93F9")).
			Width(16)

	ValStyle = lipgloss.NewStyle().
			Foreground(lipgloss.Color("#F8F8F2"))

	// Status Bar / Footer
	StatusBarStyle = lipgloss.NewStyle().
			Foreground(lipgloss.Color("#CCCCCC")).
			Background(lipgloss.Color("#282A36")).
			Padding(0, 1)

	HelpKeyStyle = lipgloss.NewStyle().
			Bold(true).
			Foreground(ColorSecondary)

	HelpDescStyle = lipgloss.NewStyle().
			Foreground(ColorMuted)
)
