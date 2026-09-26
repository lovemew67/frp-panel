package tui

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/VaalaCat/frp-panel/defs"
	"github.com/VaalaCat/frp-panel/pb"
	"github.com/samber/lo"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
)

type APIClient struct {
	BaseURL    string
	Token      string
	httpClient *http.Client
}

func NewAPIClient(baseURL, token string) *APIClient {
	baseURL = strings.TrimRight(baseURL, "/")
	if !strings.HasPrefix(baseURL, "http://") && !strings.HasPrefix(baseURL, "https://") {
		baseURL = "http://" + baseURL
	}
	return &APIClient{
		BaseURL: baseURL,
		Token:   token,
		httpClient: &http.Client{
			Timeout: 10 * time.Second,
		},
	}
}

type APIResult struct {
	Code int             `json:"code"`
	Msg  string          `json:"msg"`
	Body json.RawMessage `json:"body"`
}

func (c *APIClient) doRequest(ctx context.Context, method, path string, reqMsg protoreflect.ProtoMessage, respMsg protoreflect.ProtoMessage) error {
	var bodyReader io.Reader
	if reqMsg != nil {
		data, err := protojson.Marshal(reqMsg)
		if err != nil {
			return fmt.Errorf("marshal request json error: %w", err)
		}
		bodyReader = bytes.NewReader(data)
	}

	url := c.BaseURL + path
	req, err := http.NewRequestWithContext(ctx, method, url, bodyReader)
	if err != nil {
		return fmt.Errorf("create http request error: %w", err)
	}

	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, */*")

	if len(c.Token) > 0 {
		req.Header.Set(defs.AuthorizationKey, "Bearer "+c.Token)
	}

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("http request failed (%s): %w", path, err)
	}
	defer resp.Body.Close()

	if newToken := resp.Header.Get(defs.SetAuthorizationKey); len(newToken) > 0 {
		c.Token = newToken
	}

	respBytes, err := io.ReadAll(resp.Body)
	if err != nil {
		return fmt.Errorf("read response body error: %w", err)
	}

	if resp.StatusCode == http.StatusUnauthorized {
		return fmt.Errorf("unauthorized (401): please check your credentials or token")
	}

	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("server error (%d): %s", resp.StatusCode, string(respBytes))
	}

	if respMsg != nil {
		return decodeResponse(respBytes, respMsg)
	}

	return nil
}

func decodeResponse(respBytes []byte, respMsg protoreflect.ProtoMessage) error {
	trimmed := bytes.TrimSpace(respBytes)
	if len(trimmed) == 0 {
		return nil
	}

	protojsonOpts := protojson.UnmarshalOptions{
		DiscardUnknown: true,
	}

	// 1. If it's a JSON response, check if wrapped in APIResult envelope { "code": ..., "msg": ..., "body": ... }
	if trimmed[0] == '{' {
		var result APIResult
		if err := json.Unmarshal(trimmed, &result); err == nil && (result.Code != 0 || len(result.Body) > 0) {
			if result.Code != 0 && result.Code != 200 {
				errMsg := result.Msg
				if len(errMsg) == 0 {
					errMsg = fmt.Sprintf("API error code %d", result.Code)
				}
				return fmt.Errorf("%s", errMsg)
			}
			if len(result.Body) > 0 && string(result.Body) != "null" {
				return protojsonOpts.Unmarshal(result.Body, respMsg)
			}
			return nil
		}

		// Try unmarshaling direct protojson without envelope wrapper
		if err := protojsonOpts.Unmarshal(trimmed, respMsg); err == nil {
			return nil
		}
	}

	// 2. Try raw protobuf binary unmarshaling
	if err := proto.Unmarshal(respBytes, respMsg); err == nil {
		return nil
	}

	return fmt.Errorf("unable to decode response: %s", string(respBytes))
}

// Login authenticates with username and password
func (c *APIClient) Login(ctx context.Context, username, password string) (*pb.LoginResponse, error) {
	req := &pb.LoginRequest{
		Username: lo.ToPtr(username),
		Password: lo.ToPtr(password),
	}
	resp := &pb.LoginResponse{}
	if err := c.doRequest(ctx, http.MethodPost, "/api/v1/auth/login", req, resp); err != nil {
		return nil, err
	}
	if resp.GetStatus().GetCode() != pb.RespCode_RESP_CODE_SUCCESS {
		return nil, fmt.Errorf("login failed: %s", resp.GetStatus().GetMessage())
	}
	if resp.Token != nil && len(*resp.Token) > 0 {
		c.Token = *resp.Token
	}
	return resp, nil
}

// Register registers a new user (the first user becomes Admin)
func (c *APIClient) Register(ctx context.Context, username, password, email string) (*pb.RegisterResponse, error) {
	req := &pb.RegisterRequest{
		Username: lo.ToPtr(username),
		Password: lo.ToPtr(password),
		Email:    lo.ToPtr(email),
	}
	resp := &pb.RegisterResponse{}
	if err := c.doRequest(ctx, http.MethodPost, "/api/v1/auth/register", req, resp); err != nil {
		return nil, err
	}
	if resp.GetStatus().GetCode() != pb.RespCode_RESP_CODE_SUCCESS {
		return nil, fmt.Errorf("register failed: %s", resp.GetStatus().GetMessage())
	}
	return resp, nil
}

// GetPlatformInfo fetches Master platform metrics and info
func (c *APIClient) GetPlatformInfo(ctx context.Context) (*pb.GetPlatformInfoResponse, error) {
	resp := &pb.GetPlatformInfoResponse{}
	if err := c.doRequest(ctx, http.MethodGet, "/api/v1/platform/baseinfo", nil, resp); err != nil {
		return nil, err
	}
	return resp, nil
}

// ListClients lists client nodes
func (c *APIClient) ListClients(ctx context.Context, page, pageSize int) (*pb.ListClientsResponse, error) {
	req := &pb.ListClientsRequest{
		Page:     lo.ToPtr(int32(page)),
		PageSize: lo.ToPtr(int32(pageSize)),
	}
	resp := &pb.ListClientsResponse{}
	if err := c.doRequest(ctx, http.MethodPost, "/api/v1/client/list", req, resp); err != nil {
		return nil, err
	}
	return resp, nil
}

// GetClientsStatus queries live connectivity and ping for given client IDs
func (c *APIClient) GetClientsStatus(ctx context.Context, clientIDs []string) (*pb.GetClientsStatusResponse, error) {
	if len(clientIDs) == 0 {
		return &pb.GetClientsStatusResponse{Clients: map[string]*pb.ClientStatus{}}, nil
	}
	req := &pb.GetClientsStatusRequest{
		ClientIds:  clientIDs,
		ClientType: pb.ClientType_CLIENT_TYPE_FRPC,
	}
	resp := &pb.GetClientsStatusResponse{}
	if err := c.doRequest(ctx, http.MethodPost, "/api/v1/platform/clientsstatus", req, resp); err != nil {
		return nil, err
	}
	return resp, nil
}

// ListServers lists server nodes
func (c *APIClient) ListServers(ctx context.Context, page, pageSize int) (*pb.ListServersResponse, error) {
	req := &pb.ListServersRequest{
		Page:     lo.ToPtr(int32(page)),
		PageSize: lo.ToPtr(int32(pageSize)),
	}
	resp := &pb.ListServersResponse{}
	if err := c.doRequest(ctx, http.MethodPost, "/api/v1/server/list", req, resp); err != nil {
		return nil, err
	}
	return resp, nil
}

// ListProxyConfigs lists proxy / tunnel configs
func (c *APIClient) ListProxyConfigs(ctx context.Context, page, pageSize int) (*pb.ListProxyConfigsResponse, error) {
	req := &pb.ListProxyConfigsRequest{
		Page:     lo.ToPtr(int32(page)),
		PageSize: lo.ToPtr(int32(pageSize)),
	}
	resp := &pb.ListProxyConfigsResponse{}
	if err := c.doRequest(ctx, http.MethodPost, "/api/v1/proxy/list_configs", req, resp); err != nil {
		return nil, err
	}
	return resp, nil
}

// StartProxy starts a specific proxy configuration
func (c *APIClient) StartProxy(ctx context.Context, clientID, serverID, name string) (*pb.StartProxyResponse, error) {
	req := &pb.StartProxyRequest{
		ClientId: lo.ToPtr(clientID),
		ServerId: lo.ToPtr(serverID),
		Name:     lo.ToPtr(name),
	}
	resp := &pb.StartProxyResponse{}
	if err := c.doRequest(ctx, http.MethodPost, "/api/v1/proxy/start_proxy", req, resp); err != nil {
		return nil, err
	}
	return resp, nil
}

// StopProxy stops a specific proxy configuration
func (c *APIClient) StopProxy(ctx context.Context, clientID, serverID, name string) (*pb.StopProxyResponse, error) {
	req := &pb.StopProxyRequest{
		ClientId: lo.ToPtr(clientID),
		ServerId: lo.ToPtr(serverID),
		Name:     lo.ToPtr(name),
	}
	resp := &pb.StopProxyResponse{}
	if err := c.doRequest(ctx, http.MethodPost, "/api/v1/proxy/stop_proxy", req, resp); err != nil {
		return nil, err
	}
	return resp, nil
}

// StartFRPC starts client daemon frpc
func (c *APIClient) StartFRPC(ctx context.Context, clientID string) (*pb.StartFRPCResponse, error) {
	req := &pb.StartFRPCRequest{
		ClientId: lo.ToPtr(clientID),
	}
	resp := &pb.StartFRPCResponse{}
	if err := c.doRequest(ctx, http.MethodPost, "/api/v1/frpc/start", req, resp); err != nil {
		return nil, err
	}
	return resp, nil
}

// StopFRPC stops client daemon frpc
func (c *APIClient) StopFRPC(ctx context.Context, clientID string) (*pb.StopFRPCResponse, error) {
	req := &pb.StopFRPCRequest{
		ClientId: lo.ToPtr(clientID),
	}
	resp := &pb.StopFRPCResponse{}
	if err := c.doRequest(ctx, http.MethodPost, "/api/v1/frpc/stop", req, resp); err != nil {
		return nil, err
	}
	return resp, nil
}
