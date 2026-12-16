LocalMessenger

LocalMessenger is a simple self-hosted messaging application built with Node.js.

Features

- Real-time messaging.
- Friend and user management.
- File sharing.
- Voice and video calls.
- SQLite database.
- HTTPS support.
- Simple web interface.

Requirements

- Node.js
- npm
- Nginx
- OpenSSL
- Termux (for Android installation)

Installation

Clone the repository:

git clone https://github.com/yonukitube/LocalMessenger.git

Enter the project directory:

cd LocalMessenger

Install dependencies:

npm install

Configuration

Before starting the server:

1. Configure the paths in "https/nginx.conf" to match your project location.
2. Prepare the local CA certificate files required by the server under "https/ca/".
3. Make sure Nginx and OpenSSL are installed.

Private keys and certificates are not included in this repository.

Adding a Local CA Certificate

Create the CA directory:

mkdir -p https/ca
chmod 700 https/ca

Generate the local CA private key:

openssl genrsa -out https/ca/local-ca.key 4096

Generate the local CA certificate:

openssl req -x509 -new -sha256 -key https/ca/local-ca.key -days 3650 -out https/ca/local-ca.crt -subj "/CN=LocalMessenger Local CA"

Generate the server private key:

openssl genrsa -out https/ca/server.key 2048

Set private key permissions:

chmod 600 https/ca/local-ca.key
chmod 600 https/ca/server.key

Install "https/ca/local-ca.crt" on each device that needs to trust the LocalMessenger HTTPS connection.

Important: Never share or upload "local-ca.key". It is the private key of your local Certificate Authority.

Run

Start the server:

node server.js

The server will display the HTTPS address to access the application.

Example:

https://192.168.1.9:8444

The IP address depends on your device's network.

Project Structure

LocalMessenger/
├── public/
│   ├── index.html
│   ├── app.js
│   └── style.css
├── https/
│   └── nginx.conf
├── uploads/
├── server.js
├── add_delete.py
├── package.json
├── package-lock.json
└── .gitignore

Technologies

- Node.js
- Express
- Socket.IO
- SQLite
- HTML
- CSS
- JavaScript
- Nginx

License

No license has been specified yet.
