package tui

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/VaalaCat/frp-panel/pb"
	"github.com/charmbracelet/bubbles/spinner"
	"github.com/charmbracelet/bubbles/table"
	"github.com/charmbracelet/bubbles/textinput"
	"github.com/charmbracelet/bubbles/viewport"
	tea "github.com/charmbracelet/bubbletea"
	"github.com/charmbracelet/lipgloss"
)

type TabType int

const (
	TabOverview TabType = iota
	TabTunnels
	TabServers
	TabClients
)

var tabNames = []string{
	"Overview [1]",
	"Tunnels [2]",
	"Servers [3]",
	"Clients [4]",
}

type Options struct {
	BaseURL     string
	Username    string
	Password    string
	Token       string
	AutoRefresh time.Duration
}

// Messages
type errMsg error
type dataFetchedMsg struct {
	PlatformInfo  *pb.GetPlatformInfoResponse
	Clients       []*pb.Client
	ClientsStatus map[string]*pb.ClientStatus
	Servers       []*pb.Server
	Proxies       []*pb.ProxyConfig
	FetchedAt     time.Time
}
type loginSuccessMsg struct {
	Token string
}
type actionSuccessMsg string
type tickMsg time.Time

type Model struct {
	opts        Options
	client      *APIClient
	activeTab   TabType
	width       int
	height      int
	ready       bool
	loading     bool
	err         error
	statusMsg   string
	lastFetch   time.Time

	// Tables
	clientsTable table.Model
	serversTable table.Model
	tunnelsTable table.Model

	// Raw data for details
	clientsData   []*pb.Client
	clientsStatus map[string]*pb.ClientStatus
	serversData   []*pb.Server
	tunnelsData   []*pb.ProxyConfig
	overviewData  *pb.GetPlatformInfoResponse

	// Spinner
	spinner spinner.Model

	// Detail Modal
	showDetail     bool
	detailTitle    string
	detailViewport viewport.Model

	// Login Modal
	showLogin      bool
	isRegisterMode bool
	loginInputs    []textinput.Model
	loginFocus     int
	loginErr       string
}

func NewModel(opts Options) Model {
	if opts.AutoRefresh <= 0 {
		opts.AutoRefresh = 5 * time.Second
	}

	apiCli := NewAPIClient(opts.BaseURL, opts.Token)

	// Spinners
	s := spinner.New()
	s.Spinner = spinner.Dot
	s.Style = lipgloss.NewStyle().Foreground(ColorSecondary)

	// Tables setup
	clientCols := []table.Column{
		{Title: "Client ID", Width: 22},
		{Title: "Comment", Width: 16},
		{Title: "Status", Width: 12},
		{Title: "Ping", Width: 8},
		{Title: "Server", Width: 18},
		{Title: "Ephemeral", Width: 10},
		{Title: "State", Width: 10},
	}
	serverCols := []table.Column{
		{Title: "Server ID", Width: 22},
		{Title: "IP Address", Width: 18},
		{Title: "Comment", Width: 18},
		{Title: "Frps URLs", Width: 30},
	}
	tunnelCols := []table.Column{
		{Title: "ID", Width: 6},
		{Title: "Name", Width: 18},
		{Title: "Type", Width: 8},
		{Title: "Client ID", Width: 20},
		{Title: "Server ID", Width: 18},
		{Title: "Status", Width: 12},
	}

	tStyle := table.DefaultStyles()
	tStyle.Header = tStyle.Header.
		BorderStyle(lipgloss.NormalBorder()).
		BorderForeground(ColorBorder).
		BorderBottom(true).
		Bold(true).
		Foreground(ColorSecondary)
	tStyle.Selected = tStyle.Selected.
		Foreground(lipgloss.Color("#FFFFFF")).
		Background(lipgloss.Color("#44475A")).
		Bold(true)

	cTable := table.New(table.WithColumns(clientCols), table.WithFocused(true), table.WithStyles(tStyle))
	sTable := table.New(table.WithColumns(serverCols), table.WithFocused(true), table.WithStyles(tStyle))
	tunTable := table.New(table.WithColumns(tunnelCols), table.WithFocused(true), table.WithStyles(tStyle))

	// Login inputs: 0 = Username/Email, 1 = Email (Register), 2 = Password
	inputs := make([]textinput.Model, 3)
	inputs[0] = textinput.New()
	inputs[0].Placeholder = "Username or Email"
	inputs[0].Focus()
	inputs[0].CharLimit = 64
	inputs[0].Width = 30
	inputs[0].Prompt = "👤 "
	if opts.Username != "" {
		inputs[0].SetValue(opts.Username)
	}

	inputs[1] = textinput.New()
	inputs[1].Placeholder = "Email (e.g. admin@example.com)"
	inputs[1].CharLimit = 64
	inputs[1].Width = 30
	inputs[1].Prompt = "📧 "

	inputs[2] = textinput.New()
	inputs[2].Placeholder = "Password"
	inputs[2].EchoMode = textinput.EchoPassword
	inputs[2].EchoCharacter = '•'
	inputs[2].CharLimit = 64
	inputs[2].Width = 30
	inputs[2].Prompt = "🔑 "
	if opts.Password != "" {
		inputs[2].SetValue(opts.Password)
	}

	showLogin := len(opts.Token) == 0 && (len(opts.Username) == 0 || len(opts.Password) == 0)

	return Model{
		opts:          opts,
		client:        apiCli,
		activeTab:     TabOverview,
		loading:       !showLogin,
		spinner:       s,
		clientsTable:  cTable,
		serversTable:  sTable,
		tunnelsTable:  tunTable,
		clientsStatus: make(map[string]*pb.ClientStatus),
		showLogin:     showLogin,
		loginInputs:   inputs,
		loginFocus:    0,
	}
}

func (m Model) Init() tea.Cmd {
	cmds := []tea.Cmd{m.spinner.Tick}
	if !m.showLogin {
		// If credentials provided but no token, try login first
		if len(m.client.Token) == 0 && len(m.opts.Username) > 0 && len(m.opts.Password) > 0 {
			cmds = append(cmds, m.doLoginCmd(m.opts.Username, m.opts.Password))
		} else {
			cmds = append(cmds, m.fetchDataCmd())
		}
	}
	return tea.Batch(cmds...)
}

func (m Model) doLoginCmd(username, password string) tea.Cmd {
	return func() tea.Msg {
		ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
		defer cancel()
		resp, err := m.client.Login(ctx, username, password)
		if err != nil {
			return errMsg(err)
		}
		token := ""
		if resp.Token != nil {
			token = *resp.Token
		}
		return loginSuccessMsg{Token: token}
	}
}

func (m Model) doRegisterCmd(username, password, email string) tea.Cmd {
	return func() tea.Msg {
		ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
		defer cancel()
		_, err := m.client.Register(ctx, username, password, email)
		if err != nil {
			return errMsg(err)
		}
		// Directly login after successful registration
		resp, err := m.client.Login(ctx, username, password)
		if err != nil {
			return errMsg(fmt.Errorf("registered, but login failed: %w", err))
		}
		token := ""
		if resp.Token != nil {
			token = *resp.Token
		}
		return loginSuccessMsg{Token: token}
	}
}

func (m Model) fetchDataCmd() tea.Cmd {
	return func() tea.Msg {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()

		info, _ := m.client.GetPlatformInfo(ctx)
		cResp, err := m.client.ListClients(ctx, 1, 1000)
		if err != nil {
			return errMsg(err)
		}

		var clients []*pb.Client
		var clientIDs []string
		if cResp != nil {
			clients = cResp.GetClients()
			for _, cli := range clients {
				if cli.Id != nil {
					clientIDs = append(clientIDs, *cli.Id)
				}
			}
		}

		var statusMap = make(map[string]*pb.ClientStatus)
		if len(clientIDs) > 0 {
			sResp, err := m.client.GetClientsStatus(ctx, clientIDs)
			if err == nil && sResp != nil {
				statusMap = sResp.GetClients()
			}
		}

		sResp, _ := m.client.ListServers(ctx, 1, 1000)
		var servers []*pb.Server
		if sResp != nil {
			servers = sResp.GetServers()
		}

		pResp, _ := m.client.ListProxyConfigs(ctx, 1, 1000)
		var proxies []*pb.ProxyConfig
		if pResp != nil {
			proxies = pResp.GetProxyConfigs()
		}

		return dataFetchedMsg{
			PlatformInfo:  info,
			Clients:       clients,
			ClientsStatus: statusMap,
			Servers:       servers,
			Proxies:       proxies,
			FetchedAt:     time.Now(),
		}
	}
}

func (m Model) doToggleActionCmd() tea.Cmd {
	switch m.activeTab {
	case TabClients:
		curr := m.clientsTable.Cursor()
		if curr >= 0 && curr < len(m.clientsData) {
			cli := m.clientsData[curr]
			clientID := cli.GetId()
			stopped := cli.GetStopped()
			return func() tea.Msg {
				ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
				defer cancel()
				if stopped {
					_, err := m.client.StartFRPC(ctx, clientID)
					if err != nil {
						return errMsg(fmt.Errorf("start client failed: %w", err))
					}
					return actionSuccessMsg(fmt.Sprintf("Started client: %s", clientID))
				}
				_, err := m.client.StopFRPC(ctx, clientID)
				if err != nil {
					return errMsg(fmt.Errorf("stop client failed: %w", err))
				}
				return actionSuccessMsg(fmt.Sprintf("Stopped client: %s", clientID))
			}
		}
	case TabTunnels:
		curr := m.tunnelsTable.Cursor()
		if curr >= 0 && curr < len(m.tunnelsData) {
			tunnel := m.tunnelsData[curr]
			name := tunnel.GetName()
			clientID := tunnel.GetClientId()
			serverID := tunnel.GetServerId()
			stopped := tunnel.GetStopped()
			return func() tea.Msg {
				ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
				defer cancel()
				if stopped {
					_, err := m.client.StartProxy(ctx, clientID, serverID, name)
					if err != nil {
						return errMsg(fmt.Errorf("start proxy failed: %w", err))
					}
					return actionSuccessMsg(fmt.Sprintf("Started tunnel: %s", name))
				}
				_, err := m.client.StopProxy(ctx, clientID, serverID, name)
				if err != nil {
					return errMsg(fmt.Errorf("stop proxy failed: %w", err))
				}
				return actionSuccessMsg(fmt.Sprintf("Stopped tunnel: %s", name))
			}
		}
	}
	return nil
}

func tickAfter(d time.Duration) tea.Cmd {
	return tea.Tick(d, func(t time.Time) tea.Msg {
		return tickMsg(t)
	})
}

func (m Model) Update(msg tea.Msg) (tea.Model, tea.Cmd) {
	var cmd tea.Cmd
	var cmds []tea.Cmd

	switch msg := msg.(type) {
	case tea.WindowSizeMsg:
		m.width = msg.Width
		m.height = msg.Height
		tableHeight := m.height - 8
		if tableHeight < 5 {
			tableHeight = 5
		}
		m.clientsTable.SetHeight(tableHeight)
		m.serversTable.SetHeight(tableHeight)
		m.tunnelsTable.SetHeight(tableHeight)
		m.detailViewport.Width = m.width - 10
		m.detailViewport.Height = m.height - 10
		m.ready = true

	case spinner.TickMsg:
		m.spinner, cmd = m.spinner.Update(msg)
		return m, cmd

	case tickMsg:
		if !m.showLogin && !m.loading {
			cmds = append(cmds, m.fetchDataCmd())
		}
		cmds = append(cmds, tickAfter(m.opts.AutoRefresh))
		return m, tea.Batch(cmds...)

	case loginSuccessMsg:
		m.client.Token = msg.Token
		m.showLogin = false
		m.loginErr = ""
		m.loading = true
		cmds = append(cmds, m.fetchDataCmd(), tickAfter(m.opts.AutoRefresh))
		return m, tea.Batch(cmds...)

	case actionSuccessMsg:
		m.statusMsg = string(msg)
		cmds = append(cmds, m.fetchDataCmd())
		return m, tea.Batch(cmds...)

	case dataFetchedMsg:
		m.loading = false
		m.err = nil
		m.overviewData = msg.PlatformInfo
		m.clientsData = msg.Clients
		m.clientsStatus = msg.ClientsStatus
		m.serversData = msg.Servers
		m.tunnelsData = msg.Proxies
		m.lastFetch = msg.FetchedAt

		// Update Clients Table Rows
		clientRows := make([]table.Row, len(msg.Clients))
		for i, cli := range msg.Clients {
			cid := cli.GetId()
			comment := cli.GetComment()
			statusStr := BadgeOffline
			pingStr := "-"
			if st, ok := msg.ClientsStatus[cid]; ok {
				switch st.GetStatus() {
				case pb.ClientStatus_STATUS_ONLINE:
					statusStr = BadgeOnline
					pingStr = fmt.Sprintf("%dms", st.GetPing())
				case pb.ClientStatus_STATUS_ERROR:
					statusStr = BadgeError
				default:
					statusStr = BadgeOffline
				}
			}
			stateStr := BadgeRunning
			if cli.GetStopped() {
				stateStr = BadgeStopped
			}
			ephStr := "no"
			if cli.GetEphemeral() {
				ephStr = "yes"
			}
			clientRows[i] = table.Row{
				cid,
				comment,
				statusStr,
				pingStr,
				cli.GetServerId(),
				ephStr,
				stateStr,
			}
		}
		m.clientsTable.SetRows(clientRows)

		// Update Servers Table Rows
		serverRows := make([]table.Row, len(msg.Servers))
		for i, srv := range msg.Servers {
			urls := strings.Join(srv.GetFrpsUrls(), ", ")
			serverRows[i] = table.Row{
				srv.GetId(),
				srv.GetIp(),
				srv.GetComment(),
				urls,
			}
		}
		m.serversTable.SetRows(serverRows)

		// Update Tunnels Table Rows
		tunnelRows := make([]table.Row, len(msg.Proxies))
		for i, p := range msg.Proxies {
			status := BadgeRunning
			if p.GetStopped() {
				status = BadgeStopped
			}
			tunnelRows[i] = table.Row{
				fmt.Sprintf("%d", p.GetId()),
				p.GetName(),
				p.GetType(),
				p.GetClientId(),
				p.GetServerId(),
				status,
			}
		}
		m.tunnelsTable.SetRows(tunnelRows)

	case errMsg:
		m.loading = false
		m.err = msg
		if m.showLogin {
			m.loginErr = msg.Error()
		}

	case tea.KeyMsg:
		// Handling Modal input first
		if m.showLogin {
			switch msg.String() {
			case "ctrl+c":
				return m, tea.Quit
			case "ctrl+r":
				m.isRegisterMode = !m.isRegisterMode
				m.loginErr = ""
				m.loginFocus = 0
				for i := range m.loginInputs {
					m.loginInputs[i].Blur()
				}
				m.loginInputs[0].Focus()
				return m, nil
			case "tab", "down":
				if m.isRegisterMode {
					m.loginFocus = (m.loginFocus + 1) % 3
				} else {
					if m.loginFocus == 0 {
						m.loginFocus = 2
					} else {
						m.loginFocus = 0
					}
				}
				for i := range m.loginInputs {
					m.loginInputs[i].Blur()
				}
				m.loginInputs[m.loginFocus].Focus()
				return m, nil
			case "shift+tab", "up":
				if m.isRegisterMode {
					m.loginFocus = (m.loginFocus - 1 + 3) % 3
				} else {
					if m.loginFocus == 0 {
						m.loginFocus = 2
					} else {
						m.loginFocus = 0
					}
				}
				for i := range m.loginInputs {
					m.loginInputs[i].Blur()
				}
				m.loginInputs[m.loginFocus].Focus()
				return m, nil
			case "enter":
				u := strings.TrimSpace(m.loginInputs[0].Value())
				p := m.loginInputs[2].Value()

				if m.isRegisterMode {
					email := strings.TrimSpace(m.loginInputs[1].Value())
					if m.loginFocus == 0 {
						m.loginFocus = 1
						m.loginInputs[0].Blur()
						m.loginInputs[1].Focus()
						return m, nil
					} else if m.loginFocus == 1 {
						m.loginFocus = 2
						m.loginInputs[1].Blur()
						m.loginInputs[2].Focus()
						return m, nil
					}
					if len(u) == 0 {
						m.loginErr = "Username is required"
						return m, nil
					}
					if len(email) == 0 {
						m.loginErr = "Email is required"
						return m, nil
					}
					if len(p) == 0 {
						m.loginErr = "Password is required"
						return m, nil
					}
					m.loading = true
					return m, m.doRegisterCmd(u, p, email)
				}

				// Login mode
				if m.loginFocus == 0 && len(p) == 0 {
					m.loginFocus = 2
					m.loginInputs[0].Blur()
					m.loginInputs[2].Focus()
					return m, nil
				}
				if len(u) == 0 {
					m.loginErr = "Username or email is required"
					return m, nil
				}
				if len(p) == 0 {
					m.loginErr = "Password is required"
					return m, nil
				}
				m.loading = true
				return m, m.doLoginCmd(u, p)
			default:
				var cmd tea.Cmd
				m.loginInputs[m.loginFocus], cmd = m.loginInputs[m.loginFocus].Update(msg)
				return m, cmd
			}
		}

		if m.showDetail {
			switch msg.String() {
			case "esc", "q", "enter":
				m.showDetail = false
				return m, nil
			default:
				m.detailViewport, cmd = m.detailViewport.Update(msg)
				return m, cmd
			}
		}

		// Main navigation keys
		switch msg.String() {
		case "ctrl+c", "q":
			return m, tea.Quit
		case "tab", "right", "l":
			m.activeTab = (m.activeTab + 1) % 4
			return m, nil
		case "shift+tab", "left", "h":
			m.activeTab = (m.activeTab - 1 + 4) % 4
			return m, nil
		case "1":
			m.activeTab = TabOverview
			return m, nil
		case "2":
			m.activeTab = TabTunnels
			return m, nil
		case "3":
			m.activeTab = TabServers
			return m, nil
		case "4":
			m.activeTab = TabClients
			return m, nil
		case "r":
			m.loading = true
			m.statusMsg = "Refreshing data..."
			return m, m.fetchDataCmd()
		case "s", " ":
			return m, m.doToggleActionCmd()
		case "enter":
			m.openDetailModal()
			return m, nil
		}

		// Delegate arrow keys to active table
		switch m.activeTab {
		case TabTunnels:
			m.tunnelsTable, cmd = m.tunnelsTable.Update(msg)
			return m, cmd
		case TabServers:
			m.serversTable, cmd = m.serversTable.Update(msg)
			return m, cmd
		case TabClients:
			m.clientsTable, cmd = m.clientsTable.Update(msg)
			return m, cmd
		}
	}

	return m, nil
}

func (m *Model) openDetailModal() {
	switch m.activeTab {
	case TabClients:
		idx := m.clientsTable.Cursor()
		if idx >= 0 && idx < len(m.clientsData) {
			cli := m.clientsData[idx]
			m.detailTitle = fmt.Sprintf("Client Details: %s", cli.GetId())
			var b strings.Builder
			b.WriteString(fmt.Sprintf("%s %s\n", KeyStyle.Render("ID:"), ValStyle.Render(cli.GetId())))
			b.WriteString(fmt.Sprintf("%s %s\n", KeyStyle.Render("Secret:"), ValStyle.Render(cli.GetSecret())))
			b.WriteString(fmt.Sprintf("%s %s\n", KeyStyle.Render("Comment:"), ValStyle.Render(cli.GetComment())))
			b.WriteString(fmt.Sprintf("%s %s\n", KeyStyle.Render("Server ID:"), ValStyle.Render(cli.GetServerId())))
			b.WriteString(fmt.Sprintf("%s %s\n", KeyStyle.Render("Ephemeral:"), ValStyle.Render(fmt.Sprintf("%v", cli.GetEphemeral()))))
			b.WriteString(fmt.Sprintf("%s %s\n", KeyStyle.Render("Stopped:"), ValStyle.Render(fmt.Sprintf("%v", cli.GetStopped()))))
			if cli.LastSeenAt != nil {
				t := time.UnixMilli(*cli.LastSeenAt)
				b.WriteString(fmt.Sprintf("%s %s\n", KeyStyle.Render("Last Seen:"), ValStyle.Render(t.Format("2006-01-02 15:04:05"))))
			}
			b.WriteString(fmt.Sprintf("%s %s\n", KeyStyle.Render("FRPS URL:"), ValStyle.Render(cli.GetFrpsUrl())))
			b.WriteString("\n" + KeyStyle.Render("--- Config ---") + "\n\n")
			b.WriteString(cli.GetConfig())

			m.detailViewport.SetContent(b.String())
			m.showDetail = true
		}
	case TabServers:
		idx := m.serversTable.Cursor()
		if idx >= 0 && idx < len(m.serversData) {
			srv := m.serversData[idx]
			m.detailTitle = fmt.Sprintf("Server Details: %s", srv.GetId())
			var b strings.Builder
			b.WriteString(fmt.Sprintf("%s %s\n", KeyStyle.Render("ID:"), ValStyle.Render(srv.GetId())))
			b.WriteString(fmt.Sprintf("%s %s\n", KeyStyle.Render("IP Address:"), ValStyle.Render(srv.GetIp())))
			b.WriteString(fmt.Sprintf("%s %s\n", KeyStyle.Render("Comment:"), ValStyle.Render(srv.GetComment())))
			b.WriteString(fmt.Sprintf("%s %s\n", KeyStyle.Render("URLs:"), ValStyle.Render(strings.Join(srv.GetFrpsUrls(), ", "))))
			b.WriteString("\n" + KeyStyle.Render("--- Config ---") + "\n\n")
			b.WriteString(srv.GetConfig())

			m.detailViewport.SetContent(b.String())
			m.showDetail = true
		}
	case TabTunnels:
		idx := m.tunnelsTable.Cursor()
		if idx >= 0 && idx < len(m.tunnelsData) {
			tun := m.tunnelsData[idx]
			m.detailTitle = fmt.Sprintf("Tunnel Details: %s", tun.GetName())
			var b strings.Builder
			b.WriteString(fmt.Sprintf("%s %s\n", KeyStyle.Render("ID:"), ValStyle.Render(fmt.Sprintf("%d", tun.GetId()))))
			b.WriteString(fmt.Sprintf("%s %s\n", KeyStyle.Render("Name:"), ValStyle.Render(tun.GetName())))
			b.WriteString(fmt.Sprintf("%s %s\n", KeyStyle.Render("Type:"), ValStyle.Render(tun.GetType())))
			b.WriteString(fmt.Sprintf("%s %s\n", KeyStyle.Render("Client ID:"), ValStyle.Render(tun.GetClientId())))
			b.WriteString(fmt.Sprintf("%s %s\n", KeyStyle.Render("Server ID:"), ValStyle.Render(tun.GetServerId())))
			b.WriteString(fmt.Sprintf("%s %s\n", KeyStyle.Render("Stopped:"), ValStyle.Render(fmt.Sprintf("%v", tun.GetStopped()))))
			b.WriteString("\n" + KeyStyle.Render("--- Config ---") + "\n\n")
			b.WriteString(tun.GetConfig())

			m.detailViewport.SetContent(b.String())
			m.showDetail = true
		}
	}
}
