// Minimal pod-sandbox "pause" process for the browser-k8s node.
//
// The upstream registry.k8s.io/pause image publishes no linux/386 variant, so
// we ship our own. As PID 1 of every pod's namespaces it must do two things:
// reap orphaned zombies and terminate cleanly on SIGINT/SIGTERM. That is the
// entire contract of a sandbox container.
package main

import (
	"os"
	"os/signal"
	"syscall"
)

func main() {
	sigs := make(chan os.Signal, 1)
	signal.Notify(sigs, syscall.SIGINT, syscall.SIGTERM)

	chld := make(chan os.Signal, 1)
	signal.Notify(chld, syscall.SIGCHLD)
	go func() {
		for range chld {
			var ws syscall.WaitStatus
			for {
				pid, err := syscall.Wait4(-1, &ws, syscall.WNOHANG, nil)
				if pid <= 0 || err != nil {
					break
				}
			}
		}
	}()

	<-sigs
}
