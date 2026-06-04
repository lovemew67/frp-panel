package rpc

import (
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sync"
	"time"

	"github.com/VaalaCat/frp-panel/conf"
	"github.com/VaalaCat/frp-panel/pb"
	"github.com/VaalaCat/frp-panel/services/app"
	"github.com/VaalaCat/frp-panel/utils/logger"
	"github.com/gorilla/websocket"
	"google.golang.org/grpc"
	"google.golang.org/grpc/metadata"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
)

// dowsFrame is the JSON wire frame exchanged with the Cloudflare AgentHub Durable
// Object. It mirrors pb.ServerMessage / pb.ClientMessage. MUST stay byte-compatible
// with cf/src/do/frames.ts (decodeAgentFrame / encodeServerFrame). `data` is the
// base64 of the inner marshaled proto bytes (ServerMessage.Data / ClientMessage.Data).
type dowsFrame struct {
	Event     string `json:"event"`
	ClientId  string `json:"clientId,omitempty"`
	SessionId string `json:"sessionId,omitempty"`
	Secret    string `json:"secret,omitempty"`
	Data      string `json:"data,omitempty"`
}

// ──────────────────────────── MasterClient ────────────────────────────

type dowsMasterClient struct {
	appInstance app.Application
	wsScheme    string // ws | wss
	host        string
	insecure    bool

	mu      sync.Mutex
	current *dowsStream // the active control stream, for multiplexing stream-log/pty

	ptyMu      sync.Mutex
	ptyStreams map[string]*dowsPtyStream // active PTY sessions, keyed by DO ptySessionId
	ptyPending chan string               // ptySessionIds from EVENT_START_PTY_CONNECT awaiting PTYConnect()
}

func (m *dowsMasterClient) currentStream() *dowsStream {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.current
}

// NewDowsMasterClient builds a pb.MasterClient backed by the DO WebSocket transport.
func NewDowsMasterClient(appInstance app.Application, connInfo conf.ConnInfo) pb.MasterClient {
	wsScheme := "ws"
	if connInfo.Scheme == conf.DOWSS {
		wsScheme = "wss"
	}
	return &dowsMasterClient{
		appInstance: appInstance,
		wsScheme:    wsScheme,
		host:        connInfo.Host,
		insecure:    appInstance.GetConfig().Client.TLSInsecureSkipVerify,
		ptyStreams:  map[string]*dowsPtyStream{},
		ptyPending:  make(chan string, 8),
	}
}

func (m *dowsMasterClient) ServerSend(ctx context.Context, opts ...grpc.CallOption) (grpc.BidiStreamingClient[pb.ClientMessage, pb.ServerMessage], error) {
	stream := &dowsStream{
		wsScheme: m.wsScheme,
		host:     m.host,
		insecure: m.insecure,
		ctx:      ctx,
		owner:    m,
	}
	m.mu.Lock()
	m.current = stream // stream-log/pty multiplex over the latest control stream
	m.mu.Unlock()
	return stream, nil
}

// routePtyInput delivers a control-stream EVENT_PTY_* frame to its PTY session.
func (m *dowsMasterClient) routePtyInput(msg *pb.ServerMessage) {
	m.ptyMu.Lock()
	st := m.ptyStreams[msg.GetSessionId()]
	m.ptyMu.Unlock()
	if st != nil {
		st.deliver(msg)
	}
}

// dowsUnary POSTs a protojson request to /agent/<path> and unwraps the {code,msg,body}
// envelope, then protojson-decodes body into out.
func dowsUnary[Req proto.Message, Resp proto.Message](m *dowsMasterClient, path string, in Req, out Resp) error {
	apiURL := conf.GetAPIURL(m.appInstance.GetConfig())
	body, err := protojson.Marshal(in)
	if err != nil {
		return err
	}
	r, err := httpCli().R().
		SetHeader("Content-Type", "application/json").
		SetBodyBytes(body).
		Post(apiURL + "/agent/" + path)
	if err != nil {
		return err
	}
	var env struct {
		Code int             `json:"code"`
		Msg  string          `json:"msg"`
		Body json.RawMessage `json:"body"`
	}
	if err := json.Unmarshal(r.Bytes(), &env); err != nil {
		return err
	}
	if env.Code != 200 {
		return fmt.Errorf("agent rpc %s error: %s", path, env.Msg)
	}
	if len(env.Body) > 0 {
		return protojson.UnmarshalOptions{DiscardUnknown: true}.Unmarshal(env.Body, out)
	}
	return nil
}

func (m *dowsMasterClient) PullClientConfig(ctx context.Context, in *pb.PullClientConfigReq, opts ...grpc.CallOption) (*pb.PullClientConfigResp, error) {
	out := &pb.PullClientConfigResp{}
	if err := dowsUnary(m, "pull_client_config", in, out); err != nil {
		return nil, err
	}
	return out, nil
}

func (m *dowsMasterClient) PullServerConfig(ctx context.Context, in *pb.PullServerConfigReq, opts ...grpc.CallOption) (*pb.PullServerConfigResp, error) {
	out := &pb.PullServerConfigResp{}
	if err := dowsUnary(m, "pull_server_config", in, out); err != nil {
		return nil, err
	}
	return out, nil
}

func (m *dowsMasterClient) ListClientWorkers(ctx context.Context, in *pb.ListClientWorkersRequest, opts ...grpc.CallOption) (*pb.ListClientWorkersResponse, error) {
	out := &pb.ListClientWorkersResponse{}
	if err := dowsUnary(m, "list_client_workers", in, out); err != nil {
		return nil, err
	}
	return out, nil
}

func (m *dowsMasterClient) ListClientWireGuards(ctx context.Context, in *pb.ListClientWireGuardsRequest, opts ...grpc.CallOption) (*pb.ListClientWireGuardsResponse, error) {
	out := &pb.ListClientWireGuardsResponse{}
	if err := dowsUnary(m, "list_client_wireguards", in, out); err != nil {
		return nil, err
	}
	return out, nil
}

func (m *dowsMasterClient) FRPCAuth(ctx context.Context, in *pb.FRPAuthRequest, opts ...grpc.CallOption) (*pb.FRPAuthResponse, error) {
	out := &pb.FRPAuthResponse{}
	if err := dowsUnary(m, "frpc_auth", in, out); err != nil {
		return nil, err
	}
	return out, nil
}

func (m *dowsMasterClient) PushProxyInfo(ctx context.Context, in *pb.PushProxyInfoReq, opts ...grpc.CallOption) (*pb.PushProxyInfoResp, error) {
	out := &pb.PushProxyInfoResp{}
	if err := dowsUnary(m, "push_proxy_info", in, out); err != nil {
		return nil, err
	}
	return out, nil
}

func (m *dowsMasterClient) ReportWireGuardRuntimeInfo(ctx context.Context, in *pb.ReportWireGuardRuntimeInfoReq, opts ...grpc.CallOption) (*pb.ReportWireGuardRuntimeInfoResp, error) {
	out := &pb.ReportWireGuardRuntimeInfoResp{}
	if err := dowsUnary(m, "report_wireguard_runtime_info", in, out); err != nil {
		return nil, err
	}
	return out, nil
}

// Stream-log multiplexes over the single control WebSocket: each pushed log line is
// sent as an EVENT_STREAM_LOG_DATA frame (Data = the agent's already-base64'd line).
// The DO broadcasts it to the subscribed SSE responses. See docs/cf/02 §6.
func (m *dowsMasterClient) PushClientStreamLog(ctx context.Context, opts ...grpc.CallOption) (grpc.ClientStreamingClient[pb.PushClientStreamLogReq, pb.PushStreamLogResp], error) {
	return &dowsClientLogStream{ctrl: m.currentStream(), ctx: ctx}, nil
}

func (m *dowsMasterClient) PushServerStreamLog(ctx context.Context, opts ...grpc.CallOption) (grpc.ClientStreamingClient[pb.PushServerStreamLogReq, pb.PushStreamLogResp], error) {
	return &dowsServerLogStream{ctrl: m.currentStream(), ctx: ctx}, nil
}

// PTYConnect multiplexes a remote-shell session over the control WebSocket. The DO
// generated a ptySessionId and sent EVENT_START_PTY_CONNECT (stashed in ptyPending);
// this stream keys all its frames off that id. Browser input arrives as EVENT_PTY_*
// frames on the control stream and is routed here by dowsStream.Recv. See docs/cf/02 §7.
func (m *dowsMasterClient) PTYConnect(ctx context.Context, opts ...grpc.CallOption) (grpc.BidiStreamingClient[pb.PTYClientMessage, pb.PTYServerMessage], error) {
	var sid string
	select {
	case sid = <-m.ptyPending:
	case <-time.After(5 * time.Second):
		return nil, fmt.Errorf("dows PTYConnect: no pending pty session")
	}
	st := &dowsPtyStream{
		ctrl:      m.currentStream(),
		owner:     m,
		sessionId: sid,
		ctx:       ctx,
		recvCh:    make(chan *pb.PTYServerMessage, 64),
	}
	m.ptyMu.Lock()
	m.ptyStreams[sid] = st
	m.ptyMu.Unlock()
	return st, nil
}

// dowsPtyStream implements grpc.BidiStreamingClient[PTYClientMessage, PTYServerMessage]
// over the control WS, keyed by the DO ptySessionId.
type dowsPtyStream struct {
	ctrl      *dowsStream
	owner     *dowsMasterClient
	sessionId string
	ctx       context.Context
	recvCh    chan *pb.PTYServerMessage
	started   bool
	closeOnce sync.Once
}

func (s *dowsPtyStream) Send(msg *pb.PTYClientMessage) error {
	if !s.started {
		// First Send is the init/registration; the DO already opened the browser
		// socket, so synthesize the "ok" ack the agent's StartPTYConnect waits for.
		s.started = true
		select {
		case s.recvCh <- &pb.PTYServerMessage{Data: []byte("ok")}:
		default:
		}
		return nil
	}
	if s.ctrl == nil {
		return fmt.Errorf("dows pty: no control stream")
	}
	event := pb.Event_EVENT_PTY_DATA
	if msg.GetDone() {
		event = pb.Event_EVENT_PTY_DONE
	}
	return s.ctrl.Send(&pb.ClientMessage{
		Event:     event,
		SessionId: s.sessionId,
		Data:      msg.GetData(),
	})
}

func (s *dowsPtyStream) Recv() (*pb.PTYServerMessage, error) {
	msg, ok := <-s.recvCh
	if !ok {
		return nil, io.EOF
	}
	return msg, nil
}

// deliver converts a control-stream EVENT_PTY_* frame (browser input) into a
// PTYServerMessage for the agent's HandlePTY read loop.
func (s *dowsPtyStream) deliver(msg *pb.ServerMessage) {
	var out *pb.PTYServerMessage
	switch msg.GetEvent() {
	case pb.Event_EVENT_PTY_DATA:
		out = &pb.PTYServerMessage{Data: msg.GetData()}
	case pb.Event_EVENT_PTY_RESIZE:
		var r struct {
			Height int32 `json:"height"`
			Width  int32 `json:"width"`
		}
		_ = json.Unmarshal(msg.GetData(), &r)
		h, w := r.Height, r.Width
		out = &pb.PTYServerMessage{Height: &h, Width: &w}
	case pb.Event_EVENT_PTY_DONE:
		out = &pb.PTYServerMessage{Done: true}
	}
	if out != nil {
		select {
		case s.recvCh <- out:
		default:
		}
	}
}

func (s *dowsPtyStream) CloseSend() error {
	s.closeOnce.Do(func() {
		if s.ctrl != nil {
			_ = s.ctrl.Send(&pb.ClientMessage{Event: pb.Event_EVENT_PTY_DONE, SessionId: s.sessionId})
		}
		s.owner.ptyMu.Lock()
		delete(s.owner.ptyStreams, s.sessionId)
		s.owner.ptyMu.Unlock()
		close(s.recvCh)
	})
	return nil
}

func (s *dowsPtyStream) Header() (metadata.MD, error) { return metadata.MD{}, nil }
func (s *dowsPtyStream) Trailer() metadata.MD         { return metadata.MD{} }
func (s *dowsPtyStream) Context() context.Context     { return s.ctx }
func (s *dowsPtyStream) SendMsg(m any) error {
	pm, ok := m.(*pb.PTYClientMessage)
	if !ok {
		return fmt.Errorf("dows pty SendMsg: unexpected type %T", m)
	}
	return s.Send(pm)
}
func (s *dowsPtyStream) RecvMsg(m any) error {
	pm, ok := m.(*pb.PTYServerMessage)
	if !ok {
		return fmt.Errorf("dows pty RecvMsg: unexpected type %T", m)
	}
	got, err := s.Recv()
	if err != nil {
		return err
	}
	*pm = *got
	return nil
}

// dowsClientLogStream implements grpc.ClientStreamingClient by writing each log line
// as an EVENT_STREAM_LOG_DATA frame on the control stream.
type dowsClientLogStream struct {
	ctrl *dowsStream
	ctx  context.Context
}

func (s *dowsClientLogStream) Send(req *pb.PushClientStreamLogReq) error {
	if s.ctrl == nil {
		return fmt.Errorf("dows: no control stream for stream-log")
	}
	return s.ctrl.Send(&pb.ClientMessage{
		Event:    pb.Event_EVENT_STREAM_LOG_DATA,
		ClientId: req.GetBase().GetClientId(),
		Data:     req.GetLog(),
	})
}
func (s *dowsClientLogStream) CloseAndRecv() (*pb.PushStreamLogResp, error) { return &pb.PushStreamLogResp{}, nil }
func (s *dowsClientLogStream) Header() (metadata.MD, error)                 { return metadata.MD{}, nil }
func (s *dowsClientLogStream) Trailer() metadata.MD                         { return metadata.MD{} }
func (s *dowsClientLogStream) CloseSend() error                            { return nil }
func (s *dowsClientLogStream) Context() context.Context                     { return s.ctx }
func (s *dowsClientLogStream) SendMsg(m any) error {
	r, ok := m.(*pb.PushClientStreamLogReq)
	if !ok {
		return fmt.Errorf("dows log SendMsg: unexpected type %T", m)
	}
	return s.Send(r)
}
func (s *dowsClientLogStream) RecvMsg(m any) error { return nil }

// dowsServerLogStream is the frps-server analog.
type dowsServerLogStream struct {
	ctrl *dowsStream
	ctx  context.Context
}

func (s *dowsServerLogStream) Send(req *pb.PushServerStreamLogReq) error {
	if s.ctrl == nil {
		return fmt.Errorf("dows: no control stream for stream-log")
	}
	return s.ctrl.Send(&pb.ClientMessage{
		Event:    pb.Event_EVENT_STREAM_LOG_DATA,
		ClientId: req.GetBase().GetServerId(),
		Data:     req.GetLog(),
	})
}
func (s *dowsServerLogStream) CloseAndRecv() (*pb.PushStreamLogResp, error) { return &pb.PushStreamLogResp{}, nil }
func (s *dowsServerLogStream) Header() (metadata.MD, error)                 { return metadata.MD{}, nil }
func (s *dowsServerLogStream) Trailer() metadata.MD                         { return metadata.MD{} }
func (s *dowsServerLogStream) CloseSend() error                            { return nil }
func (s *dowsServerLogStream) Context() context.Context                     { return s.ctx }
func (s *dowsServerLogStream) SendMsg(m any) error {
	r, ok := m.(*pb.PushServerStreamLogReq)
	if !ok {
		return fmt.Errorf("dows server log SendMsg: unexpected type %T", m)
	}
	return s.Send(r)
}
func (s *dowsServerLogStream) RecvMsg(m any) error { return nil }

// ──────────────────────────── ServerSend stream ────────────────────────────

// dowsStream implements grpc.BidiStreamingClient[ClientMessage, ServerMessage] over a
// WebSocket to the DO. It dials lazily on the first Send (the register frame), reading
// the agent kind (client/server) from the register event so it can route to the right DO.
type dowsStream struct {
	wsScheme string
	host     string
	insecure bool
	ctx      context.Context
	owner    *dowsMasterClient // for PTY input routing (nil for non-control streams)

	conn      *websocket.Conn
	connected bool
	writeMu   sync.Mutex
}

func (s *dowsStream) connect(first *pb.ClientMessage) error {
	kind := "client"
	if first.GetEvent() == pb.Event_EVENT_REGISTER_SERVER {
		kind = "server"
	}
	wsURL := fmt.Sprintf("%s://%s/agent/connect?id=%s&type=%s",
		s.wsScheme, s.host, url.QueryEscape(first.GetClientId()), kind)

	dialer := websocket.DefaultDialer
	if s.insecure {
		dialer = &websocket.Dialer{
			TLSClientConfig:  &tls.Config{InsecureSkipVerify: true},
			HandshakeTimeout: 45 * time.Second,
		}
	}
	conn, _, err := dialer.Dial(wsURL, http.Header{})
	if err != nil {
		return err
	}
	logger.Logger(s.ctx).Infof("dows connected to %s", wsURL)
	s.conn = conn
	s.connected = true
	return nil
}

func (s *dowsStream) Send(msg *pb.ClientMessage) error {
	if !s.connected {
		if err := s.connect(msg); err != nil {
			return err
		}
	}
	frame := dowsFrame{
		Event:     msg.GetEvent().String(),
		ClientId:  msg.GetClientId(),
		SessionId: msg.GetSessionId(),
		Secret:    msg.GetSecret(),
	}
	if len(msg.GetData()) > 0 {
		frame.Data = base64.StdEncoding.EncodeToString(msg.GetData())
	}
	b, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.conn.WriteMessage(websocket.TextMessage, b)
}

func (s *dowsStream) Recv() (*pb.ServerMessage, error) {
	if !s.connected || s.conn == nil {
		return nil, fmt.Errorf("dows stream not started")
	}
	for {
		_, data, err := s.conn.ReadMessage()
		if err != nil {
			return nil, err
		}
		var f dowsFrame
		if err := json.Unmarshal(data, &f); err != nil {
			return nil, err
		}
		msg := &pb.ServerMessage{
			Event:     pb.Event(pb.Event_value[f.Event]),
			ClientId:  f.ClientId,
			SessionId: f.SessionId,
		}
		if f.Data != "" {
			if raw, derr := base64.StdEncoding.DecodeString(f.Data); derr == nil {
				msg.Data = raw
			}
		}

		switch msg.GetEvent() {
		case pb.Event_EVENT_START_PTY_CONNECT:
			// Stash the DO ptySessionId for the PTYConnect() call this event triggers,
			// then dispatch normally so StartPTYConnect runs.
			if s.owner != nil {
				select {
				case s.owner.ptyPending <- msg.GetSessionId():
				default:
				}
			}
			return msg, nil
		case pb.Event_EVENT_PTY_DATA, pb.Event_EVENT_PTY_RESIZE, pb.Event_EVENT_PTY_DONE:
			// Browser input for an active PTY session — siphon to the PTY stream,
			// do NOT surface to the control dispatch loop.
			if s.owner != nil {
				s.owner.routePtyInput(msg)
			}
			continue
		default:
			return msg, nil
		}
	}
}

// grpc.ClientStream surface (mostly no-ops; this is not a real gRPC stream).
func (s *dowsStream) Header() (metadata.MD, error) { return metadata.MD{}, nil }
func (s *dowsStream) Trailer() metadata.MD         { return metadata.MD{} }
func (s *dowsStream) Context() context.Context     { return s.ctx }
func (s *dowsStream) CloseSend() error {
	if s.conn != nil {
		return s.conn.Close()
	}
	return nil
}
func (s *dowsStream) SendMsg(m any) error {
	cm, ok := m.(*pb.ClientMessage)
	if !ok {
		return fmt.Errorf("dows SendMsg: unexpected type %T", m)
	}
	return s.Send(cm)
}
func (s *dowsStream) RecvMsg(m any) error {
	sm, ok := m.(*pb.ServerMessage)
	if !ok {
		return fmt.Errorf("dows RecvMsg: unexpected type %T", m)
	}
	got, err := s.Recv()
	if err != nil {
		return err
	}
	*sm = *got
	return nil
}
