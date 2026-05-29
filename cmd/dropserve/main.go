package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"dropserve/internal/cli"
	"dropserve/internal/config"
	"dropserve/internal/control"
	"dropserve/internal/publicapi"
	"dropserve/internal/sweeper"
)

const version = "dev"

func main() {
	if len(os.Args) < 2 {
		if err := cli.RunOpen(nil, os.Stdout, os.Stderr); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				return
			}
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}

	switch os.Args[1] {
	case "open":
		if err := cli.RunOpen(os.Args[2:], os.Stdout, os.Stderr); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				return
			}
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
	case "host":
		if err := cli.RunHost(os.Args[2:], os.Stdout, os.Stderr); err != nil {
			if errors.Is(err, flag.ErrHelp) {
				return
			}
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
	case "serve":
		if err := runServe(os.Args[2:]); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
	case "version":
		fmt.Fprintln(os.Stdout, version)
	case "help", "-h", "--help", "-help":
		usage()
	default:
		fmt.Fprintf(os.Stderr, "unknown command: %s\n", os.Args[1])
		usage()
		os.Exit(1)
	}
}

func runServe(args []string) error {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	var port int
	fs.IntVar(&port, "port", 0, "Override server port")
	if err := fs.Parse(args); err != nil {
		return err
	}

	publicAddr := config.PublicAddr(port)
	controlAddr := config.ControlAddr(config.PublicPort(port))
	store := control.NewStore()
	publicLogger := log.New(os.Stdout, "public ", log.LstdFlags)
	controlLogger := log.New(os.Stdout, "control ", log.LstdFlags)

	// The control API binds loopback only so it is never reachable across the
	// LAN; the public API (uploads + pages + downloads) binds the public address.
	publicMux := http.NewServeMux()
	publicMux.Handle("/", publicapi.NewServer(store, publicLogger).Handler())
	publicServer := &http.Server{
		Addr:              publicAddr,
		Handler:           publicMux,
		ReadHeaderTimeout: 5 * time.Second,
	}
	controlServer := &http.Server{
		Addr:              controlAddr,
		Handler:           control.NewServer(store, controlLogger).Handler(),
		ReadHeaderTimeout: 5 * time.Second,
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	sweepLogger := log.New(os.Stdout, "sweep ", log.LstdFlags)
	sweeper := sweeper.New(sweeper.Config{
		TempDirName:      config.TempDirName(),
		SweepInterval:    config.SweepInterval(),
		PartMaxAge:       config.PartMaxAge(),
		PortalIdleMaxAge: config.PortalIdleMaxAge(),
		Roots:            config.SweepRoots(),
	}, store, sweepLogger)
	if err := sweeper.RunOnce(ctx); err != nil {
		sweepLogger.Printf("startup sweep failed: %v", err)
	}
	go sweeper.Run(ctx)

	go func() {
		<-ctx.Done()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = publicServer.Shutdown(shutdownCtx)
		_ = controlServer.Shutdown(shutdownCtx)
	}()

	errCh := make(chan error, 2)
	go func() {
		publicLogger.Printf("public API listening on %s", publicAddr)
		errCh <- publicServer.ListenAndServe()
	}()
	go func() {
		controlLogger.Printf("control API listening on %s (loopback only)", controlAddr)
		errCh <- controlServer.ListenAndServe()
	}()

	err := <-errCh
	if err != nil && !errors.Is(err, http.ErrServerClosed) {
		return fmt.Errorf("server failed: %w", err)
	}

	return nil
}

func usage() {
	fmt.Fprintln(os.Stderr, "DropServe CLI")
	fmt.Fprintln(os.Stderr, "\nUsage:")
	fmt.Fprintln(os.Stderr, "  dropserve (defaults to: open)")
	fmt.Fprintln(os.Stderr, "  dropserve open [--minutes N] [--reusable] [--policy overwrite|autorename] [--host HOST] [--port N]")
	fmt.Fprintln(os.Stderr, "  dropserve host [--minutes N] [--host HOST] [--port N] <file>")
	fmt.Fprintln(os.Stderr, "  dropserve serve [--port N]")
	fmt.Fprintln(os.Stderr, "  dropserve version")
}
