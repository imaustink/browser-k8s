# A real linux/386 nginx, built from Alpine's 32-bit port (there is no reliable
# upstream i386/nginx image). Self-contained config so we don't depend on the
# distro's default site layout; logs go to stdout/stderr so `kubectl logs` works.
FROM docker.io/i386/alpine:3.21
RUN apk add --no-cache nginx \
 && mkdir -p /run/nginx /usr/share/nginx/html
COPY nginx.conf /etc/nginx/nginx.conf
COPY index.html /usr/share/nginx/html/index.html
EXPOSE 80
# Run in the foreground so it stays PID 1 of the container.
CMD ["nginx", "-g", "daemon off;"]
