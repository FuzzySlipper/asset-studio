package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
)

const studioMCPProtocolVersion = "2024-11-05"

type jsonRPCRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type jsonRPCResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  any             `json:"result,omitempty"`
	Error   *jsonRPCError   `json:"error,omitempty"`
}

type jsonRPCError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

func runMCP(args []string) error {
	for _, a := range args {
		if a == "-h" || a == "--help" || a == "help" {
			fmt.Println(`Run the lightweight Asset Studio stdio MCP server (exposes a single progressive discovery tool: studio_guide)

Usage:
  studio mcp

MCP client configuration example:
  {
    "mcpServers": {
      "asset-studio": {
        "command": "studio",
        "args": ["mcp"]
      }
    }
  }`)
			return nil
		}
	}
	return serveStudioMCP(os.Stdin, os.Stdout)
}

func serveStudioMCP(in io.Reader, out io.Writer) error {
	br := bufio.NewReader(in)
	bw := bufio.NewWriter(out)

	for {
		rawMsg, framed, err := readMCPMessage(br)
		if err != nil {
			if err == io.EOF {
				return nil
			}
			return err
		}
		if len(rawMsg) == 0 {
			continue
		}

		var req jsonRPCRequest
		if err := json.Unmarshal(rawMsg, &req); err != nil {
			resp := jsonRPCResponse{
				JSONRPC: "2.0",
				ID:      json.RawMessage("null"),
				Error:   &jsonRPCError{Code: -32700, Message: "parse error: " + err.Error()},
			}
			if werr := writeMCPMessage(bw, resp, framed); werr != nil {
				return werr
			}
			continue
		}

		// JSON-RPC notifications have no ID and expect no response.
		if len(req.ID) == 0 || string(req.ID) == "null" && strings.HasPrefix(req.Method, "notifications/") {
			continue
		}

		resp := handleMCPRequest(req)
		if err := writeMCPMessage(bw, resp, framed); err != nil {
			return err
		}
	}
}

func readMCPMessage(r *bufio.Reader) ([]byte, bool, error) {
	for {
		line, err := r.ReadString('\n')
		if err != nil && len(line) == 0 {
			return nil, false, err
		}
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			if err != nil {
				return nil, false, err
			}
			continue
		}
		// Support optional Content-Length framing (LSP/early MCP clients) alongside newline-delimited JSON.
		if strings.HasPrefix(strings.ToLower(trimmed), "content-length:") {
			val := strings.TrimSpace(trimmed[len("content-length:"):])
			n, convErr := strconv.Atoi(val)
			if convErr != nil || n < 0 {
				return nil, true, fmt.Errorf("invalid Content-Length %q", val)
			}
			for {
				hdr, herr := r.ReadString('\n')
				if herr != nil && len(hdr) == 0 {
					return nil, true, herr
				}
				if strings.TrimSpace(hdr) == "" {
					break
				}
			}
			buf := make([]byte, n)
			if _, rerr := io.ReadFull(r, buf); rerr != nil {
				return nil, true, rerr
			}
			return buf, true, nil
		}
		return []byte(trimmed), false, nil
	}
}

func writeMCPMessage(w *bufio.Writer, resp jsonRPCResponse, framed bool) error {
	data, err := json.Marshal(resp)
	if err != nil {
		return err
	}
	if framed {
		if _, err := fmt.Fprintf(w, "Content-Length: %d\r\n\r\n", len(data)); err != nil {
			return err
		}
		if _, err := w.Write(data); err != nil {
			return err
		}
	} else {
		if _, err := w.Write(data); err != nil {
			return err
		}
		if err := w.WriteByte('\n'); err != nil {
			return err
		}
	}
	return w.Flush()
}

func handleMCPRequest(req jsonRPCRequest) jsonRPCResponse {
	switch req.Method {
	case "initialize":
		var p struct {
			ProtocolVersion string `json:"protocolVersion"`
		}
		_ = json.Unmarshal(req.Params, &p)
		proto := studioMCPProtocolVersion
		if strings.TrimSpace(p.ProtocolVersion) != "" {
			proto = p.ProtocolVersion
		}
		return jsonRPCResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result: map[string]any{
				"protocolVersion": proto,
				"capabilities": map[string]any{
					"tools": map[string]any{},
				},
				"serverInfo": map[string]any{
					"name":    "asset-studio",
					"version": version,
				},
			},
		}

	case "ping":
		return jsonRPCResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result:  map[string]any{},
		}

	case "tools/list":
		return jsonRPCResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result: map[string]any{
				"tools": []map[string]any{studioGuideToolSchema()},
			},
		}

	case "tools/call":
		var p struct {
			Name      string `json:"name"`
			Arguments struct {
				Topic   string `json:"topic"`
				Project string `json:"project"`
				Dir     string `json:"dir"`
			} `json:"arguments"`
		}
		if err := json.Unmarshal(req.Params, &p); err != nil {
			return jsonRPCResponse{
				JSONRPC: "2.0",
				ID:      req.ID,
				Error:   &jsonRPCError{Code: -32602, Message: "invalid params: " + err.Error()},
			}
		}
		if p.Name != "studio_guide" {
			return jsonRPCResponse{
				JSONRPC: "2.0",
				ID:      req.ID,
				Error:   &jsonRPCError{Code: -32602, Message: fmt.Sprintf("unknown tool %q (only studio_guide is provided)", p.Name)},
			}
		}
		text, _, err := buildStudioGuide(p.Arguments.Topic, p.Arguments.Project, p.Arguments.Dir)
		if err != nil {
			return jsonRPCResponse{
				JSONRPC: "2.0",
				ID:      req.ID,
				Result: map[string]any{
					"isError": true,
					"content": []map[string]any{
						{"type": "text", "text": err.Error()},
					},
				},
			}
		}
		return jsonRPCResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result: map[string]any{
				"content": []map[string]any{
					{"type": "text", "text": text},
				},
			},
		}

	default:
		return jsonRPCResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Error:   &jsonRPCError{Code: -32601, Message: fmt.Sprintf("method not found: %s", req.Method)},
		}
	}
}

func studioGuideToolSchema() map[string]any {
	return map[string]any{
		"name": "studio_guide",
		"description": "Progressive discovery guide for the Asset Studio CLI (`studio`, installed on PATH). " +
			"Call with no topic for a compact domain map (wiki/docs, tasks, motion, voxel, parahuman, paracritter, parabot, wardrobe/wig, splat/vdtm/glb, imggen/comfy, texture/2d/fx, pipeline playbooks, review/feed/catalog) and registered Hub projects. " +
			"Pass a topic (e.g. 'wiki', 'motion', 'voxel', 'imggen', 'projects') to pull only that domain's exact CLI commands, workflows, and reference doc paths without context bloat.",
		"inputSchema": map[string]any{
			"type":                 "object",
			"additionalProperties": false,
			"properties": map[string]any{
				"topic": map[string]any{
					"type":        "string",
					"description": "Optional domain to drill into: wiki, tasks, motion, voxel, parahuman, paracritter, parabot, wardrobe, splat, imggen, texture, pipeline, review, or projects. Omit for the compact overview map.",
				},
				"project": map[string]any{
					"type":        "string",
					"description": "Optional registered Studio Hub project ID (or directory path) to include live project/taxonomy context.",
				},
				"dir": map[string]any{
					"type":        "string",
					"description": "Optional project directory path to inspect when not using a Hub project ID.",
				},
			},
		},
		"annotations": map[string]any{
			"title":          "Asset Studio CLI Guide",
			"readOnlyHint":   true,
			"idempotentHint": true,
			"openWorldHint":  false,
		},
	}
}
