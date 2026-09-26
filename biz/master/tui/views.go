package tui

import (
	"fmt"
	"strings"

	"github.com/charmbracelet/lipgloss"
)

func (m Model) View() string {
	if m.width == 0 {
		return "Initializing terminal interface..."
	}

	// 1. Header
	var headerRight string
	if m.loading {
		headerRight = fmt.Sprintf(" %s Loading...", m.spinner.View())
	} else if m.err != nil {
		headerRight = lipgloss.NewStyle().Foreground(ColorDanger).Render(fmt.Sprintf(" Error: %v", m.err))
	} else if len(m.statusMsg) > 0 {
		headerRight = lipgloss.NewStyle().Foreground(ColorSuccess).Render(fmt.Sprintf(" %s", m.statusMsg))
	} else if !m.lastFetch.IsZero() {
		headerRight = lipgloss.NewStyle().Foreground(ColorMuted).Render(fmt.Sprintf(" Updated: %s", m.lastFetch.Format("15:04:05")))
	}

	headerLeft := HeaderStyle.Render("⚡ FRP-Panel Master TUI")
	masterInfo := MasterURLStyle.Render(m.opts.BaseURL)
	header := lipgloss.JoinHorizontal(lipgloss.Center, headerLeft, masterInfo, headerRight)

	// 2. Tab Bar
	var tabs []string
	for i, name := range tabNames {
		if TabType(i) == m.activeTab {
			tabs = append(tabs, ActiveTabStyle.Render(name))
		} else {
			tabs = append(tabs, InactiveTabStyle.Render(name))
		}
	}
	tabBar := lipgloss.JoinHorizontal(lipgloss.Top, tabs...)
	tabLine := lipgloss.NewStyle().
		BorderStyle(lipgloss.NormalBorder()).
		BorderBottom(true).
		BorderForeground(ColorBorder).
		Width(m.width).
		Render(tabBar)

	// 3. Body View
	var body string
	if m.showLogin {
		body = m.renderLoginModal()
	} else if m.showDetail {
		body = m.renderDetailModal()
	} else {
		switch m.activeTab {
		case TabOverview:
			body = m.renderOverviewTab()
		case TabTunnels:
			body = m.tunnelsTable.View()
		case TabServers:
			body = m.serversTable.View()
		case TabClients:
			body = m.clientsTable.View()
		}
	}

	// 4. Footer & Help
	helpKeys := []string{
		HelpKeyStyle.Render("1-4/Tab") + " " + HelpDescStyle.Render("Switch Tab"),
		HelpKeyStyle.Render("↑/↓/j/k") + " " + HelpDescStyle.Render("Navigate"),
		HelpKeyStyle.Render("Enter") + " " + HelpDescStyle.Render("Detail"),
		HelpKeyStyle.Render("Space/s") + " " + HelpDescStyle.Render("Start/Stop"),
		HelpKeyStyle.Render("r") + " " + HelpDescStyle.Render("Refresh"),
		HelpKeyStyle.Render("q") + " " + HelpDescStyle.Render("Quit"),
	}
	helpBar := StatusBarStyle.Width(m.width).Render(strings.Join(helpKeys, "  •  "))

	return lipgloss.JoinVertical(lipgloss.Left, header, tabLine, body, helpBar)
}

func (m Model) renderOverviewTab() string {
	boxStyle := lipgloss.NewStyle().
		Border(lipgloss.RoundedBorder()).
		BorderForeground(ColorBorder).
		Padding(1, 2).
		Margin(1, 1).
		Width(m.width/2 - 4)

	titleStyle := lipgloss.NewStyle().Bold(true).Foreground(ColorSecondary).MarginBottom(1)

	// Card 1: Platform & Master Info
	var s1 strings.Builder
	s1.WriteString(titleStyle.Render("📡 Master Node Status") + "\n\n")
	s1.WriteString(fmt.Sprintf("%s %s\n", KeyStyle.Render("Base API:"), ValStyle.Render(m.opts.BaseURL)))
	if m.overviewData != nil {
		clientApi := m.overviewData.GetClientApiUrl()
		if len(clientApi) == 0 {
			clientApi = "(not set)"
		}
		clientRpc := m.overviewData.GetClientRpcUrl()
		if len(clientRpc) == 0 {
			clientRpc = "(not set)"
		}

		s1.WriteString(fmt.Sprintf("%s %s\n", KeyStyle.Render("Client API:"), ValStyle.Render(clientApi)))
		s1.WriteString(fmt.Sprintf("%s %s\n", KeyStyle.Render("Client RPC:"), ValStyle.Render(clientRpc)))
		if ghProxy := m.overviewData.GetGithubProxyUrl(); len(ghProxy) > 0 {
			s1.WriteString(fmt.Sprintf("%s %s\n", KeyStyle.Render("GitHub Proxy:"), ValStyle.Render(ghProxy)))
		}
	}
	card1 := boxStyle.Render(s1.String())

	// Card 2: Metrics Summary
	var s2 strings.Builder
	s2.WriteString(titleStyle.Render("📊 Cluster Statistics") + "\n\n")

	onlineCount := 0
	for _, st := range m.clientsStatus {
		if st.GetStatus() == 1 { // ONLINE
			onlineCount++
		}
	}

	totalClients := len(m.clientsData)
	totalServers := len(m.serversData)
	totalProxies := len(m.tunnelsData)
	activeProxies := 0
	for _, p := range m.tunnelsData {
		if !p.GetStopped() {
			activeProxies++
		}
	}

	s2.WriteString(fmt.Sprintf("%s %s (%d active / %d total)\n", KeyStyle.Render("Tunnels:"), ValStyle.Render(fmt.Sprintf("%d", totalProxies)), activeProxies, totalProxies))
	s2.WriteString(fmt.Sprintf("%s %s\n", KeyStyle.Render("Servers:"), ValStyle.Render(fmt.Sprintf("%d", totalServers))))
	s2.WriteString(fmt.Sprintf("%s %s (%d online / %d total)\n", KeyStyle.Render("Clients:"), ValStyle.Render(fmt.Sprintf("%d", totalClients)), onlineCount, totalClients))
	s2.WriteString(fmt.Sprintf("%s %s\n", KeyStyle.Render("Auto Refresh:"), ValStyle.Render(m.opts.AutoRefresh.String())))
	if !m.lastFetch.IsZero() {
		s2.WriteString(fmt.Sprintf("%s %s\n", KeyStyle.Render("Last Sync:"), ValStyle.Render(m.lastFetch.Format("2006-01-02 15:04:05"))))
	}
	card2 := boxStyle.Render(s2.String())

	return lipgloss.JoinHorizontal(lipgloss.Top, card1, card2)
}

func (m Model) renderDetailModal() string {
	modalWidth := m.width - 6
	if modalWidth < 40 {
		modalWidth = 40
	}
	modalHeight := m.height - 8
	if modalHeight < 10 {
		modalHeight = 10
	}

	title := ModalTitleStyle.Render(m.detailTitle)
	hint := lipgloss.NewStyle().Foreground(ColorMuted).Render("\n[Esc / Enter] Close modal • [↑/↓] Scroll")

	box := ModalBoxStyle.
		Width(modalWidth).
		Height(modalHeight).
		Render(lipgloss.JoinVertical(lipgloss.Left, title, m.detailViewport.View(), hint))

	return lipgloss.Place(m.width, m.height-6, lipgloss.Center, lipgloss.Center, box)
}

func (m Model) renderLoginModal() string {
	boxWidth := 54
	titleText := "🔐 Master Login"
	toggleHint := "[Ctrl+R] Switch to Register (First Admin)"
	if m.isRegisterMode {
		titleText = "📝 Register Master Admin"
		toggleHint = "[Ctrl+R] Switch to Login"
	}
	title := ModalTitleStyle.Render(titleText)

	var errMsg string
	if len(m.loginErr) > 0 {
		errStyle := lipgloss.NewStyle().Foreground(ColorDanger)
		errMsg = errStyle.Render("Error: "+m.loginErr) + "\n"
		if strings.Contains(strings.ToLower(m.loginErr), "invalid username or password") {
			errMsg += lipgloss.NewStyle().Foreground(ColorWarning).Render("💡 Hint: If this is a fresh Master, press Ctrl+R to register the first Admin account!") + "\n"
		}
		errMsg += "\n"
	}

	var inputsView string
	if m.isRegisterMode {
		inputsView = fmt.Sprintf("%s\n\n%s\n\n%s",
			m.loginInputs[0].View(),
			m.loginInputs[1].View(),
			m.loginInputs[2].View(),
		)
	} else {
		inputsView = fmt.Sprintf("%s\n\n%s",
			m.loginInputs[0].View(),
			m.loginInputs[2].View(),
		)
	}

	content := fmt.Sprintf("%s\nMaster API: %s\n\n%s\n\n%s\n%s",
		title,
		lipgloss.NewStyle().Foreground(ColorSecondary).Render(m.opts.BaseURL),
		inputsView,
		lipgloss.NewStyle().Foreground(ColorMuted).Render("[Tab/Enter] Next Field • [Enter] Submit • [Ctrl+C] Exit"),
		lipgloss.NewStyle().Foreground(ColorSecondary).Render(toggleHint),
	)

	box := ModalBoxStyle.
		Width(boxWidth).
		Render(errMsg + content)

	return lipgloss.Place(m.width, m.height-6, lipgloss.Center, lipgloss.Center, box)
}
