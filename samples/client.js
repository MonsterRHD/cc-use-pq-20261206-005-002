export function requestGateway(baseUrl) {
  return async (path, { method = 'GET', auth, data, body, headers = {} } = {}) => {
    if (data !== undefined) {
      headers = { 'content-type': 'application/json', ...headers };
      body = JSON.stringify(data);
    }
    if (auth) {
      headers = { authorization: auth, ...headers };
    }
    const response = await fetch(baseUrl + path, { method, body, headers });
    return { status: response.status, headers: response.headers, body: await response.json() };
  };
}

export function listenLocally(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve('http://127.0.0.1:' + server.address().port));
  });
}

export function closeServer(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}
