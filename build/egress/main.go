// egress gives a browser-k8s node a way out: its HTTP and HTTPS requests are
// made by the page, with fetch(). A browser can't open sockets, but it can
// fetch from any site that allows it (CORS), so the node gets those sites
// and nothing else.
//
//	egress ca DIR                      make a CA (DIR/ca.crt, DIR/ca.key)
//	egress serve -ca DIR [-addr IP] [-port 5556]
//	egress spec -bundle FILE < default.json > spec.json
//
// serve answers every DNS query (A) with -addr, which k8s-boot binds on the
// node's loopback, so the node and its Pods (routed through the node) reach
// this program for any name. On port 443 it terminates TLS with a
// certificate for the name the client asked for (SNI), signed by the CA the
// node trusts; on port 80 it takes plain HTTP. Either way it sends the
// request as plain HTTP/1.1 over vsock to the page, which fetches it and
// answers. The page's side is src/net/egress.ts.
//
// spec makes the OCI spec containerd starts every container from
// (base_runtime_spec): containerd's default, plus the node's CA bundle (which
// has the CA) mounted where images keep theirs, so Pods trust it too.
package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"math/big"
	"net"
	"net/http"
	"net/http/httputil"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"golang.org/x/net/dns/dnsmessage"
	"golang.org/x/sys/unix"
)

func main() {
	log.SetFlags(log.Ltime)
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: egress ca DIR | egress serve -ca DIR [-addr IP] [-port N] [-dns ADDR] | egress spec -bundle FILE")
		os.Exit(2)
	}
	switch os.Args[1] {
	case "ca":
		if len(os.Args) != 3 {
			log.Fatal("usage: egress ca DIR")
		}
		if err := makeCA(os.Args[2]); err != nil {
			log.Fatal(err)
		}
	case "serve":
		fs := flag.NewFlagSet("serve", flag.ExitOnError)
		caDir := fs.String("ca", "", "the CA's directory (egress ca)")
		addr := fs.String("addr", "198.18.0.1", "the address every name resolves to (bound on lo)")
		port := fs.Uint("port", 5556, "the page's vsock port")
		dnsAddr := fs.String("dns", ":53", "where to answer DNS")
		fs.Parse(os.Args[2:])
		if err := serve(*caDir, *addr, uint32(*port), *dnsAddr); err != nil {
			log.Fatal(err)
		}
	case "spec":
		fs := flag.NewFlagSet("spec", flag.ExitOnError)
		bundle := fs.String("bundle", "", "the CA bundle to mount (with the egress CA)")
		fs.Parse(os.Args[2:])
		if err := spec(*bundle, os.Stdin, os.Stdout); err != nil {
			log.Fatal(err)
		}
	default:
		log.Fatalf("unknown command %q", os.Args[1])
	}
}

// --- Containers trust the CA ---------------------------------------------------

// Where images keep their CA bundle: Debian, Ubuntu and Alpine; Fedora, RHEL
// and Amazon Linux. A path an image doesn't have is made (empty) to mount on.
var bundlePaths = []string{"/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt"}

// Runtimes that bring their own roots instead of the system's: Node.js adds
// these, Python's requests (and pip) uses them instead of certifi's.
var bundleEnv = []string{"NODE_EXTRA_CA_CERTS", "REQUESTS_CA_BUNDLE"}

// spec reads an OCI runtime spec (k3s ctr oci spec) and writes it back with
// bundle mounted read-only at bundlePaths, and bundleEnv pointing at it. A
// Pod's own volume at one of those paths still wins: containerd drops a
// base spec's mount where the container has one.
func spec(bundle string, in io.Reader, out io.Writer) error {
	if bundle == "" {
		return errors.New("spec: -bundle is required")
	}
	var s map[string]any
	if err := json.NewDecoder(in).Decode(&s); err != nil {
		return fmt.Errorf("spec: reading the default spec: %w", err)
	}
	mounts, _ := s["mounts"].([]any)
	for _, p := range bundlePaths {
		mounts = append(mounts, map[string]any{
			"destination": p, "type": "bind", "source": bundle,
			"options": []string{"rbind", "ro", "nosuid", "nodev", "noexec"},
		})
	}
	s["mounts"] = mounts
	proc, ok := s["process"].(map[string]any)
	if !ok {
		return errors.New("spec: the default spec has no process")
	}
	env, _ := proc["env"].([]any)
	for _, k := range bundleEnv {
		env = append(env, k+"="+bundlePaths[0])
	}
	proc["env"] = env
	enc := json.NewEncoder(out)
	enc.SetIndent("", "  ")
	return enc.Encode(s)
}

// --- The CA --------------------------------------------------------------------

func makeCA(dir string) error {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return err
	}
	serial, _ := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 62))
	host, _ := os.Hostname()
	tmpl := &x509.Certificate{
		SerialNumber:          serial,
		Subject:               pkix.Name{CommonName: "browser-k8s egress CA (" + host + ")", Organization: []string{"browser-k8s"}},
		NotBefore:             time.Now().Add(-24 * time.Hour),
		NotAfter:              time.Now().Add(10 * 365 * 24 * time.Hour),
		IsCA:                  true,
		BasicConstraintsValid: true,
		MaxPathLenZero:        true,
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		return err
	}
	kder, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(dir, "ca.key"), pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: kder}), 0o600); err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(dir, "ca.crt"), pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o644)
}

type minter struct {
	ca    *x509.Certificate
	key   *ecdsa.PrivateKey
	leaf  *ecdsa.PrivateKey
	mu    sync.Mutex
	certs map[string]*tls.Certificate
}

func loadMinter(dir string) (*minter, error) {
	pair, err := tls.LoadX509KeyPair(filepath.Join(dir, "ca.crt"), filepath.Join(dir, "ca.key"))
	if err != nil {
		return nil, err
	}
	ca, err := x509.ParseCertificate(pair.Certificate[0])
	if err != nil {
		return nil, err
	}
	key, ok := pair.PrivateKey.(*ecdsa.PrivateKey)
	if !ok {
		return nil, errors.New("the CA key isn't ECDSA")
	}
	leaf, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	return &minter{ca: ca, key: key, leaf: leaf, certs: map[string]*tls.Certificate{}}, nil
}

// cert is a certificate for name (a host name, or an IP address), made once.
func (m *minter) cert(name string) (*tls.Certificate, error) {
	name = strings.ToLower(strings.TrimSuffix(name, "."))
	if name == "" {
		name = "unknown.invalid"
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if c := m.certs[name]; c != nil {
		return c, nil
	}
	serial, _ := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 62))
	tmpl := &x509.Certificate{
		SerialNumber: serial,
		Subject:      pkix.Name{CommonName: name},
		NotBefore:    time.Now().Add(-24 * time.Hour),
		NotAfter:     time.Now().Add(90 * 24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	if ip := net.ParseIP(name); ip != nil {
		tmpl.IPAddresses = []net.IP{ip}
	} else {
		tmpl.DNSNames = []string{name}
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, m.ca, &m.leaf.PublicKey, m.key)
	if err != nil {
		return nil, err
	}
	c := &tls.Certificate{Certificate: [][]byte{der, m.ca.Raw}, PrivateKey: m.leaf}
	m.certs[name] = c
	return c, nil
}

// --- Serving -------------------------------------------------------------------

func serve(caDir, addr string, port uint32, dnsAddr string) error {
	m, err := loadMinter(caDir)
	if err != nil {
		return fmt.Errorf("the CA: %w", err)
	}
	ip := net.ParseIP(addr).To4()
	if ip == nil {
		return fmt.Errorf("-addr %q: not an IPv4 address", addr)
	}

	// Each request goes over its own vsock connection: the page answers and
	// closes it.
	transport := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return dialVsock(port)
		},
		DisableKeepAlives:     true,
		DisableCompression:    true,
		ResponseHeaderTimeout: 5 * time.Minute,
	}
	proxy := func(scheme string) http.Handler {
		return &httputil.ReverseProxy{
			Rewrite: func(r *httputil.ProxyRequest) {
				r.Out.URL.Scheme = "http"
				r.Out.URL.Host = r.In.Host
				r.Out.Host = r.In.Host
				r.Out.Header.Set("X-Browser-K8s-Scheme", scheme)
				r.Out.Header.Del("X-Forwarded-For")
			},
			Transport:     transport,
			FlushInterval: -1,
			ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
				log.Printf("%s %s://%s%s: %v", r.Method, scheme, r.Host, r.URL.RequestURI(), err)
				http.Error(w, "browser-k8s egress: the page didn't answer: "+err.Error(), http.StatusBadGateway)
			},
		}
	}

	errs := make(chan error, 4)
	go func() { errs <- serveDNS("udp", dnsAddr, ip) }()
	go func() { errs <- serveDNS("tcp", dnsAddr, ip) }()
	go func() {
		srv := &http.Server{Addr: net.JoinHostPort(addr, "80"), Handler: proxy("http"), ReadHeaderTimeout: time.Minute}
		errs <- srv.ListenAndServe()
	}()
	go func() {
		srv := &http.Server{
			Addr:              net.JoinHostPort(addr, "443"),
			Handler:           proxy("https"),
			ReadHeaderTimeout: time.Minute,
			TLSConfig: &tls.Config{
				NextProtos: []string{"http/1.1"},
				GetCertificate: func(h *tls.ClientHelloInfo) (*tls.Certificate, error) {
					return m.cert(h.ServerName)
				},
			},
			// HTTP/2 off: the clients here all speak HTTP/1.1, and the proxy is simpler for it.
			TLSNextProto: map[string]func(*http.Server, *tls.Conn, http.Handler){},
		}
		errs <- srv.ListenAndServeTLS("", "")
	}()
	log.Printf("egress: every name is %s; HTTP and HTTPS go to the page (vsock port %d)", addr, port)
	return <-errs
}

func dialVsock(port uint32) (net.Conn, error) {
	fd, err := unix.Socket(unix.AF_VSOCK, unix.SOCK_STREAM|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	if err := unix.Connect(fd, &unix.SockaddrVM{CID: unix.VMADDR_CID_HOST, Port: port}); err != nil {
		unix.Close(fd)
		return nil, fmt.Errorf("vsock connect 2:%d: %v", port, err)
	}
	// net.FileConn doesn't know vsock (getsockname fails): wrap the file
	// itself, non-blocking so Go's poller (and deadlines) handle it.
	if err := unix.SetNonblock(fd, true); err != nil {
		unix.Close(fd)
		return nil, err
	}
	return vsockConn{os.NewFile(uintptr(fd), "vsock")}, nil
}

type vsockConn struct{ *os.File }

type vsockAddr struct{}

func (vsockAddr) Network() string { return "vsock" }
func (vsockAddr) String() string  { return "vsock:2" }

func (vsockConn) LocalAddr() net.Addr  { return vsockAddr{} }
func (vsockConn) RemoteAddr() net.Addr { return vsockAddr{} }

// --- DNS -----------------------------------------------------------------------

// serveDNS answers every A query with ip, and every other query with no
// records: there is only one address to go to, and the name travels in the
// request (SNI, or the Host header).
func serveDNS(network, addr string, ip net.IP) error {
	answer := func(q []byte) []byte {
		var p dnsmessage.Parser
		h, err := p.Start(q)
		if err != nil {
			return nil
		}
		qs, err := p.AllQuestions()
		if err != nil || len(qs) == 0 {
			return nil
		}
		b := dnsmessage.NewBuilder(nil, dnsmessage.Header{ID: h.ID, Response: true, Authoritative: true, RecursionDesired: h.RecursionDesired, RecursionAvailable: true})
		b.EnableCompression()
		b.StartQuestions()
		b.Question(qs[0])
		b.StartAnswers()
		if qs[0].Type == dnsmessage.TypeA && qs[0].Class == dnsmessage.ClassINET {
			var a [4]byte
			copy(a[:], ip)
			b.AResource(dnsmessage.ResourceHeader{Name: qs[0].Name, Class: dnsmessage.ClassINET, TTL: 60}, dnsmessage.AResource{A: a})
		}
		out, err := b.Finish()
		if err != nil {
			return nil
		}
		return out
	}
	if network == "udp" {
		pc, err := net.ListenPacket("udp", addr)
		if err != nil {
			return err
		}
		buf := make([]byte, 1500)
		for {
			n, from, err := pc.ReadFrom(buf)
			if err != nil {
				return err
			}
			if out := answer(buf[:n]); out != nil {
				pc.WriteTo(out, from)
			}
		}
	}
	l, err := net.Listen("tcp", addr)
	if err != nil {
		return err
	}
	for {
		c, err := l.Accept()
		if err != nil {
			return err
		}
		go func() {
			defer c.Close()
			c.SetDeadline(time.Now().Add(10 * time.Second))
			var n [2]byte
			for {
				if _, err := ioReadFull(c, n[:]); err != nil {
					return
				}
				q := make([]byte, int(n[0])<<8|int(n[1]))
				if _, err := ioReadFull(c, q); err != nil {
					return
				}
				out := answer(q)
				if out == nil {
					return
				}
				c.Write(append([]byte{byte(len(out) >> 8), byte(len(out))}, out...))
			}
		}()
	}
}

func ioReadFull(c net.Conn, b []byte) (int, error) {
	n := 0
	for n < len(b) {
		m, err := c.Read(b[n:])
		n += m
		if err != nil {
			return n, err
		}
	}
	return n, nil
}
