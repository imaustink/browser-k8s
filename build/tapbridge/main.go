// tapbridge connects a TAP device in the guest to the page over vsock, so
// the page can switch Ethernet frames between browser-k8s nodes (each node
// is its own unkernel instance). Each frame crosses the stream as a 2-byte
// big-endian length followed by the frame.
//
//	tapbridge [-dev tap0] [-port 5555]
//
// The device must exist already (ip tuntap add tap0 mode tap); configure
// its address and bring it up after tapbridge has attached.
package main

import (
	"bufio"
	"encoding/binary"
	"flag"
	"fmt"
	"io"
	"os"
	"unsafe"

	"golang.org/x/sys/unix"
)

const maxFrame = 65535

func openTap(name string) (*os.File, error) {
	fd, err := unix.Open("/dev/net/tun", unix.O_RDWR|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	var ifr [unix.IFNAMSIZ + 64]byte
	copy(ifr[:unix.IFNAMSIZ-1], name)
	binary.NativeEndian.PutUint16(ifr[unix.IFNAMSIZ:], unix.IFF_TAP|unix.IFF_NO_PI)
	if _, _, e := unix.Syscall(unix.SYS_IOCTL, uintptr(fd), uintptr(unix.TUNSETIFF), uintptr(unsafe.Pointer(&ifr[0]))); e != 0 {
		unix.Close(fd)
		return nil, fmt.Errorf("TUNSETIFF %s: %v", name, e)
	}
	return os.NewFile(uintptr(fd), "/dev/net/tun"), nil
}

func dialHost(port uint32) (*os.File, error) {
	fd, err := unix.Socket(unix.AF_VSOCK, unix.SOCK_STREAM|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	if err := unix.Connect(fd, &unix.SockaddrVM{CID: unix.VMADDR_CID_HOST, Port: port}); err != nil {
		unix.Close(fd)
		return nil, fmt.Errorf("vsock connect 2:%d: %v", port, err)
	}
	return os.NewFile(uintptr(fd), "vsock"), nil
}

func main() {
	dev := flag.String("dev", "tap0", "TAP device")
	port := flag.Uint("port", 5555, "host vsock port")
	flag.Parse()
	tap, err := openTap(*dev)
	if err != nil {
		fmt.Fprintln(os.Stderr, "tapbridge:", err)
		os.Exit(1)
	}
	host, err := dialHost(uint32(*port))
	if err != nil {
		fmt.Fprintln(os.Stderr, "tapbridge:", err)
		os.Exit(1)
	}
	done := make(chan error, 2)
	// TAP -> host: one read is one frame.
	go func() {
		buf := make([]byte, 2+maxFrame)
		w := bufio.NewWriterSize(host, 256*1024)
		for {
			n, err := tap.Read(buf[2:])
			if err != nil {
				done <- fmt.Errorf("tap read: %v", err)
				return
			}
			binary.BigEndian.PutUint16(buf, uint16(n))
			if _, err := w.Write(buf[:2+n]); err != nil {
				done <- fmt.Errorf("host write: %v", err)
				return
			}
			// Flush when no more frames are queued right now. A TAP fd has
			// no cheap "pending" query, so flush every frame: the vsock write
			// is one copy into the ring, and batching is the host's job.
			if err := w.Flush(); err != nil {
				done <- fmt.Errorf("host write: %v", err)
				return
			}
		}
	}()
	// host -> TAP.
	go func() {
		r := bufio.NewReaderSize(host, 256*1024)
		var hdr [2]byte
		buf := make([]byte, maxFrame)
		for {
			if _, err := io.ReadFull(r, hdr[:]); err != nil {
				done <- fmt.Errorf("host read: %v", err)
				return
			}
			n := int(binary.BigEndian.Uint16(hdr[:]))
			if _, err := io.ReadFull(r, buf[:n]); err != nil {
				done <- fmt.Errorf("host read: %v", err)
				return
			}
			if _, err := tap.Write(buf[:n]); err != nil {
				// A frame the device refuses (too big, interface down) is
				// dropped, as a switch port would.
				continue
			}
		}
	}()
	fmt.Fprintln(os.Stderr, "tapbridge:", <-done)
	os.Exit(1)
}
