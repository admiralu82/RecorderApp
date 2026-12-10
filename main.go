package main

import (
	"embed"
	"flag"
	"fmt"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"runtime"
)

//go:embed static
var staticFS embed.FS

func main() {
	port := flag.Int("port", 8383, "port to listen on")
	flag.Parse()

	content, err := fs.Sub(staticFS, "static")
	if err != nil {
		log.Fatal(err)
	}

	addr := fmt.Sprintf("localhost:%d", *port)
	listener, err := net.Listen("tcp", addr)
	if err != nil {
		log.Fatalf("cannot listen on %s: %v", addr, err)
	}

	url := "http://" + addr
	fmt.Println("Serving on " + url)
	go openBrowser(url)

	if err := http.Serve(listener, http.FileServer(http.FS(content))); err != nil {
		log.Fatal(err)
	}
}

func openBrowser(url string) {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		cmd = exec.Command("rundll32", "url.dll,FileProtocolHandler", url)
	case "darwin":
		cmd = exec.Command("open", url)
	default:
		cmd = exec.Command("xdg-open", url)
	}
	if err := cmd.Start(); err != nil {
		fmt.Fprintf(os.Stderr, "cannot open browser: %v\n", err)
	}
}
