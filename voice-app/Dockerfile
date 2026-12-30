FROM node:20-slim

WORKDIR /app

# ffmpeg: Lautstärke je Stimme nach der Sprachsynthese (tts_gain_db, 23.12.)
# openssh-client: Mitschnitte bei der Anlage abholen (lib/mitschnitt.js)
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg openssh-client && rm -rf /var/lib/apt/lists/*

# Install dependencies first (better caching)
COPY package*.json ./
RUN npm install --production

# Copy application code
COPY . .

# Create audio directory
RUN mkdir -p /app/audio

# HTTP API port
EXPOSE 3000
# WebSocket for audio streaming
EXPOSE 3001

CMD ["node", "index.js"]
