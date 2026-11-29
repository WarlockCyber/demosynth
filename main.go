// Command demosynth поднимает локальную студию: mp3 на входе — процедурная
// демосценная демка на выходе. Вся обработка звука и рендер живут в браузере
// (Web Audio + WebGL2), сервер отдаёт встроенные ассеты и открывает окно.
package main

import (
	"context"
	"embed"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"runtime"
	"strings"
	"syscall"
	"time"
)

const version = "0.1.0"

//go:embed all:web
var embeddedWeb embed.FS

// newHandler собирает маршруты студии. Отделён от main, чтобы тесты могли
// ходить по нему напрямую через httptest без запуска слушателя.
func newHandler() (http.Handler, error) {
	assets, err := fs.Sub(embeddedWeb, "web")
	if err != nil {
		return nil, fmt.Errorf("embed web: %w", err)
	}

	mux := http.NewServeMux()

	mux.HandleFunc("GET /api/health", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"status":  "ok",
			"service": "demosynth",
			"version": version,
			"go":      runtime.Version(),
		})
	})

	mux.HandleFunc("GET /api/meta", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"name":    "DEMOSYNTH",
			"version": version,
			"pipeline": []string{
				"decode", "spectral-analysis", "tempo", "segmentation",
				"director", "webgl2-render", "fx", "composite", "record",
			},
			"scenes": []string{
				"tunnel", "warp", "metaball", "grid", "kaleido",
				"star", "plasma", "moire", "helix",
			},
			"effects": []string{
				"glitch", "pixel", "wave", "mirror",
				"quant", "interlace", "hue", "strobe",
			},
		})
	})

	fileServer := http.FileServerFS(assets)
	mux.Handle("/", withHeaders(assetsOnly(fileServer)))

	return mux, nil
}

// assetsOnly держит файловый сервер в рамках его работы: только чтение и
// никаких листингов каталогов. Листинг не утечка секретов, но это карта
// внутренностей студии, которая никому не нужна.
func assetsOnly(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if r.URL.Path != "/" && strings.HasSuffix(r.URL.Path, "/") {
			http.NotFound(w, r)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(v); err != nil {
		log.Printf("write json: %v", err)
	}
}

// withHeaders запрещает кеширование: студия живёт локально, а
// разработка идёт правкой файлов без пересборки.
func withHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Cache-Control", "no-store")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "no-referrer")
		next.ServeHTTP(w, r)
	})
}

func main() {
	addr := flag.String("addr", "127.0.0.1:8080", "адрес HTTP-сервера (порт 0 — любой свободный)")
	openBrowser := flag.Bool("open", true, "открыть браузер после запуска")
	flag.Parse()

	handler, err := newHandler()
	if err != nil {
		log.Fatalf("demosynth: %v", err)
	}

	ln, err := net.Listen("tcp", *addr)
	if err != nil {
		log.Fatalf("demosynth: слушатель %s: %v", *addr, err)
	}

	url := "http://" + ln.Addr().String() + "/"
	fmt.Printf("DEMOSYNTH %s\n  студия: %s\n  стоп:   Ctrl+C\n", version, url)

	srv := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	serveErr := make(chan error, 1)
	go func() {
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			serveErr <- err
			return
		}
		serveErr <- nil
	}()

	if *openBrowser {
		go launch(url)
	}

	select {
	case err := <-serveErr:
		if err != nil {
			log.Fatalf("demosynth: %v", err)
		}
	case <-ctx.Done():
		fmt.Println("\nостанавливаюсь…")
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := srv.Shutdown(shutdownCtx); err != nil {
			log.Printf("demosynth: shutdown: %v", err)
		}
	}
}

// launch открывает страницу в системном браузере. Ошибки намеренно
// игнорируются: в headless-окружении открывалки может не быть вовсе,
// и это не повод не поднимать студию.
func launch(url string) {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.Command("open", url)
	case "windows":
		cmd = exec.Command("rundll32", "url.dll,FileProtocolHandler", url)
	default:
		cmd = exec.Command("xdg-open", url)
	}
	_ = cmd.Start()
}
