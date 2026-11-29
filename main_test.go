package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestHandlerServesStudio(t *testing.T) {
	h, err := newHandler()
	if err != nil {
		t.Fatalf("newHandler: %v", err)
	}
	srv := httptest.NewServer(h)
	defer srv.Close()

	cases := []struct {
		path       string
		wantStatus int
		wantType   string
		wantSubstr string
	}{
		{"/", http.StatusOK, "text/html", "DEMOSYNTH"},
		{"/index.html", http.StatusOK, "text/html", "DEMOSYNTH"},
		{"/styles.css", http.StatusOK, "text/css", "--"},
		{"/js/app.js", http.StatusOK, "javascript", "export"},
		{"/js/dsp.js", http.StatusOK, "javascript", "estimateTempo"},
		{"/js/shaders.js", http.StatusOK, "javascript", "uniform"},
		{"/harness.html", http.StatusOK, "text/html", "harness"},
	}

	for _, tc := range cases {
		t.Run(tc.path, func(t *testing.T) {
			resp, err := http.Get(srv.URL + tc.path)
			if err != nil {
				t.Fatalf("GET %s: %v", tc.path, err)
			}
			defer resp.Body.Close()

			if resp.StatusCode != tc.wantStatus {
				t.Fatalf("status = %d, want %d", resp.StatusCode, tc.wantStatus)
			}
			if ct := resp.Header.Get("Content-Type"); !strings.Contains(ct, tc.wantType) {
				t.Errorf("content-type = %q, want contains %q", ct, tc.wantType)
			}
			if resp.Header.Get("Cache-Control") != "no-store" {
				t.Errorf("cache-control = %q, want no-store", resp.Header.Get("Cache-Control"))
			}
			body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
			if err != nil {
				t.Fatalf("read %s: %v", tc.path, err)
			}
			if !strings.Contains(string(body), tc.wantSubstr) {
				t.Errorf("body does not contain %q", tc.wantSubstr)
			}
		})
	}
}

func TestHealth(t *testing.T) {
	h, err := newHandler()
	if err != nil {
		t.Fatalf("newHandler: %v", err)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/health", nil))

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	var payload struct {
		Status  string `json:"status"`
		Service string `json:"service"`
		Version string `json:"version"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if payload.Status != "ok" || payload.Service != "demosynth" {
		t.Errorf("unexpected payload: %+v", payload)
	}
	if payload.Version != version {
		t.Errorf("version = %q, want %q", payload.Version, version)
	}
}

func TestAssetsOnly(t *testing.T) {
	h, err := newHandler()
	if err != nil {
		t.Fatalf("newHandler: %v", err)
	}

	cases := []struct {
		name   string
		method string
		path   string
		want   int
	}{
		{"корень отдаёт студию", http.MethodGet, "/", http.StatusOK},
		{"файл отдаётся", http.MethodGet, "/js/dsp.js", http.StatusOK},
		{"HEAD допустим", http.MethodHead, "/styles.css", http.StatusOK},
		{"листинг каталога закрыт", http.MethodGet, "/js/", http.StatusNotFound},
		{"POST запрещён", http.MethodPost, "/", http.StatusMethodNotAllowed},
		{"PUT запрещён", http.MethodPut, "/js/app.js", http.StatusMethodNotAllowed},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(tc.method, tc.path, nil)
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != tc.want {
				t.Fatalf("%s %s: status = %d, want %d", tc.method, tc.path, rec.Code, tc.want)
			}
			if tc.want == http.StatusMethodNotAllowed && rec.Header().Get("Allow") == "" {
				t.Error("405 без заголовка Allow")
			}
		})
	}
}

// Студия не должна отдавать ничего за пределами встроенной папки web/.
func TestNoSourceLeak(t *testing.T) {
	h, err := newHandler()
	if err != nil {
		t.Fatalf("newHandler: %v", err)
	}
	for _, path := range []string{"/main.go", "/go.mod", "/../main.go", "/web/../main.go"} {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		if rec.Code == http.StatusOK && strings.Contains(rec.Body.String(), "package main") {
			t.Errorf("%s leaked source", path)
		}
	}
}
