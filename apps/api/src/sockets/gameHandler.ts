import { WebSocket } from "ws";
import { RoomManager } from "../services/RoomManager";
import { db, gameSessions, playerScores } from "@zelos/db";

import { z } from "zod";

const EventSchema = z.object({
    action: z.string(),
    pin: z.string().optional(),
    playerName: z.string().optional(),
    quizId: z.string().optional(),
    answerId: z.number().optional(),
    questionNumber: z.number().optional(),
}).passthrough();

const hostConnections = new Map<string, WebSocket>();
const playerConnections = new Map<string, Set<WebSocket>>();

const roomTimers = new Map<string, NodeJS.Timeout>();
const roomState = new Map<string, {
    isAcceptingAnswers: boolean;
    currentQuestionNumber: number; // 1-based
    startedAt: number;
    expiresAt: number; // Unix timestamp of when the timer hits zero
    answeredBy: Set<string>; // players who have answered the current question
}>();

// Which player each socket joined as, so nobody can answer under someone else's name
const playerIdentity = new WeakMap<WebSocket, { pin: string; playerName: string }>();

type Question = NonNullable<Awaited<ReturnType<typeof RoomManager.getQuestion>>>;

// What clients are allowed to see. Never send isCorrect: it gives the answer away.
const questionPayload = (question: Question, questionNumber: number, timeLimit: number) =>
    JSON.stringify({
        event: "question_active",
        questionNumber,
        questionText: question.questionText,
        timeLimit,
        options: question.options.map((option, id) => ({ id, text: option.text })),
    });

const broadcastToPlayers = (pin: string, payload: string) => {
    playerConnections.get(pin)?.forEach((player) => {
        if (player.readyState === WebSocket.OPEN) player.send(payload);
    });
};

const startQuestionTimer = (pin: string, timeLimit: number, questionNumber: number) => {
    roomState.set(pin, {
        isAcceptingAnswers: true,
        currentQuestionNumber: questionNumber,
        startedAt: Date.now(),
        expiresAt: Date.now() + (timeLimit * 1000),
        answeredBy: new Set(),
    });

    if (roomTimers.has(pin)) clearTimeout(roomTimers.get(pin)!);

    const timer = setTimeout(async () => {
        roomState.set(pin, { ...roomState.get(pin)!, isAcceptingAnswers: false });

        const leaderboard = await RoomManager.getLeaderboard(pin);
        const payload = JSON.stringify({ event: "leaderboard_updated", leaderboard });

        const hostSocket = hostConnections.get(pin);
        if (hostSocket && hostSocket.readyState === WebSocket.OPEN) hostSocket.send(payload);

        const playersInRoom = playerConnections.get(pin);
        if (playersInRoom) {
            playersInRoom.forEach((p) => p.readyState === WebSocket.OPEN && p.send(payload));
        }
    }, timeLimit * 1000);

    roomTimers.set(pin, timer);
};

export const gameHandler = async (ws: WebSocket, rawMessage: string) => {
    let message;
    try {
        try {
            const parsedJson = JSON.parse(rawMessage);
            message = EventSchema.parse(parsedJson);
        } catch (error) {
            console.error("Blocked invalid payload");
            ws.send(JSON.stringify({ event: "error", message: "Invalid payload format" }));
            return; // Kill the execution immediately
        }
        switch (message.action) {
            case "CREATE_ROOM": {
                if (!message.quizId) throw new Error("Missing quizId");

                const pin = await RoomManager.createRoom(message.quizId);

                ws.send(JSON.stringify({
                    event: "room_created",
                    pin: pin,
                    message: `Lobby opened! Players can join with PIN: ${pin}`
                }));

                hostConnections.set(pin, ws); //Websocket of da host
                playerConnections.set(pin, new Set()); //Websockets of da players

                break;
            }
            case "JOIN_ROOM": {
                if (!message.pin || !message.playerName) throw new Error("Missing pin or playerName");

                const success = await RoomManager.joinRoom(message.pin, message.playerName);

                if (success) {

                    const room = playerConnections.get(message.pin);
                    if (room) room.add(ws);
                    playerIdentity.set(ws, { pin: message.pin, playerName: message.playerName });
                    ws.send(JSON.stringify({
                        event: "joined_successfully",
                        pin: message.pin,
                        playerName: message.playerName
                    }));

                    // Broadcasting to host that a new challenger approaches
                    const hostSocket = hostConnections.get(message.pin);
                    if (hostSocket && hostSocket.readyState === WebSocket.OPEN) {
                        hostSocket.send(JSON.stringify({
                            event: "player_joined",
                            playerName: message.playerName,
                            message: `${message.playerName} has entered the lobby!`
                        }));
                    }
                } else {
                    ws.send(JSON.stringify({
                        event: "error",
                        message: "Invalid PIN or Room Expired"
                    }));
                }

                break;
            }
            case "START_GAME": {
                const pin = message.pin;
                if (!pin) {
                    ws.send(JSON.stringify({ event: "error", message: "Missing PIN" }));
                    break;
                }
                if (hostConnections.get(pin!) !== ws) {
                    ws.send(JSON.stringify({
                        event: "error",
                        message: "Only the host can start the game"
                    }));
                    return;
                }

                const firstQuestion = await RoomManager.getQuestion(pin!, 0);

                if (!firstQuestion) {
                    ws.send(JSON.stringify({ event: "error", message: "Failed to load questions from cache" }));
                    break;
                }

                const timeLimit = firstQuestion.timeLimit || 30;

                const payload = questionPayload(firstQuestion, 1, timeLimit);
                ws.send(payload);
                broadcastToPlayers(pin, payload);

                startQuestionTimer(pin!, timeLimit, 1);


                break;
            }

            case "SUBMIT_ANSWER": {
                const { pin, playerName, answerId, questionNumber } = message;

                if (!pin || !playerName || answerId === undefined || questionNumber === undefined) {
                    ws.send(JSON.stringify({ event: "error", message: "Missing answer data" }));
                    break;
                }

                const identity = playerIdentity.get(ws);
                if (identity?.pin !== pin || identity.playerName !== playerName) {
                    ws.send(JSON.stringify({ event: "error", message: "Join the room before answering" }));
                    break;
                }

                const answeredAt = Date.now();
                const state = roomState.get(pin);
                if (!state || !state.isAcceptingAnswers || answeredAt >= state.expiresAt) {
                    ws.send(JSON.stringify({ event: "error", message: "Time is up! No points awarded." }));
                    break;
                }
                if (questionNumber !== state.currentQuestionNumber) {
                    ws.send(JSON.stringify({ event: "error", message: "That question isn't active" }));
                    break;
                }
                if (state.answeredBy.has(playerName)) {
                    ws.send(JSON.stringify({ event: "error", message: "You already answered this question" }));
                    break;
                }
                // Recorded before the first await, so two quick messages can't both count
                state.answeredBy.add(playerName);

                const currentQ = await RoomManager.getQuestion(pin, questionNumber - 1);
                const isCorrect = currentQ?.options[answerId]?.isCorrect === true;
                let points = 0;

                if (isCorrect) {
                    // Base 500 + up to 500 more for speed, timed by the server
                    const elapsed = (answeredAt - state.startedAt) / (state.expiresAt - state.startedAt);
                    points = Math.round(500 + 500 * (1 - elapsed));
                }

                await RoomManager.submitScore(pin!, playerName, points);

                ws.send(JSON.stringify({
                    event: "answer_received",
                    isCorrect,
                    pointsEarned: points
                }));

                const hostSocket = hostConnections.get(pin!);
                if (hostSocket && hostSocket.readyState === WebSocket.OPEN) {
                    hostSocket.send(JSON.stringify({
                        event: "player_answered",
                        playerName: playerName
                    }));
                }

                break;
            }

            case "SHOW_LEADERBOARD": {
                const pin = message.pin;
                if (!pin) {
                    ws.send(JSON.stringify({ event: "error", message: "Missing PIN" }));
                    break;
                }
                if (hostConnections.get(pin!) !== ws) {
                    ws.send(JSON.stringify({
                        event: "error",
                        message: "Only the host can view the leaderboard"
                    }));
                    break;
                }
                const leaderboard = await RoomManager.getLeaderboard(pin!);


                const payload = {
                    event: "leaderboard_update",
                    leaderboard: leaderboard
                };

                ws.send(JSON.stringify(payload));

                const playersInRoom = playerConnections.get(pin!);
                if (playersInRoom) {
                    playersInRoom.forEach((playerSocket) => {
                        if (playerSocket.readyState === WebSocket.OPEN) {
                            playerSocket.send(JSON.stringify(payload));
                        }
                    });
                }
                break;
            }

            case "NEXT_QUESTION": {
                const pin = message.pin;
                if (!pin || message.questionNumber === undefined) {
                    ws.send(JSON.stringify({ event: "error", message: "Missing PIN or Question Number" }));
                    break;
                }

                if (hostConnections.get(pin!) !== ws) {
                    ws.send(JSON.stringify({ event: "error", message: "Only the host can trigger the next question" }));
                    break;
                }

                const nextIndex = message.questionNumber! - 1;
                const nextQ = await RoomManager.getQuestion(pin!, nextIndex);

                if (!nextQ) {
                    ws.send(JSON.stringify({ event: "quiz_completed" }));
                    break;
                }

                const timeLimit = nextQ.timeLimit || 30;

                const payload = questionPayload(nextQ, message.questionNumber, timeLimit);
                ws.send(payload);
                broadcastToPlayers(pin, payload);

                startQuestionTimer(pin, timeLimit, message.questionNumber);
                break;
            }

            case "RECONNECT": {
                const { pin, playerName } = message;
                if (!pin || !playerName) {
                    ws.send(JSON.stringify({ event: "error", message: "Missing reconnection data" }));
                    break;
                }

                const isValidPlayer = await RoomManager.hasPlayer(pin, playerName);
                if (!isValidPlayer) {
                    ws.send(JSON.stringify({ event: "error", message: "Session expired or room closed." }));
                    break;
                }

                let room = playerConnections.get(pin);
                if (!room) {
                    room = new Set();
                    playerConnections.set(pin, room);
                }
                room.add(ws);
                playerIdentity.set(ws, { pin, playerName });

                const state = roomState.get(pin);

                if (!state) {
                    ws.send(JSON.stringify({ event: "reconnected", status: "waiting_in_lobby" }));
                    break;
                }

                const currentQ = await RoomManager.getQuestion(pin, state.currentQuestionNumber - 1);

                if (currentQ && state.isAcceptingAnswers) {
                    const timeLeft = Math.max(0, Math.floor((state.expiresAt - Date.now()) / 1000));

                    ws.send(questionPayload(currentQ, state.currentQuestionNumber, timeLeft));
                } else {
                    const leaderboard = await RoomManager.getLeaderboard(pin);
                    ws.send(JSON.stringify({ event: "leaderboard_updated", leaderboard }));
                }
                break;
            }

            case "END_GAME": {
                const pin = message.pin;
                if (!pin) {
                    ws.send(JSON.stringify({ event: "error", message: "Missing PIN" }));
                    break;
                }

                if (hostConnections.get(pin!) !== ws) {
                    ws.send(JSON.stringify({ event: "error", message: "Only the host can end the game" }));
                    break;
                }

                clearTimeout(roomTimers.get(pin));
                roomTimers.delete(pin);
                roomState.delete(pin);

                const finalLeaderboard = await RoomManager.getLeaderboard(pin!);
                const quizId = await RoomManager.getQuizId(pin!);
                const payload = JSON.stringify({
                    event: "game_over",
                    leaderboard: finalLeaderboard
                });

                ws.send(payload);
                const playersInRoom = playerConnections.get(pin!);
                if (playersInRoom) {
                    playersInRoom.forEach((playerSocket) => {
                        if (playerSocket.readyState === WebSocket.OPEN) playerSocket.send(payload);
                    });
                }

                if (quizId && finalLeaderboard.length > 0) {
                    try {
                        const [session] = await db.insert(gameSessions).values({
                            quizId: quizId
                        }).returning();

                        const scoresToInsert = finalLeaderboard.map((player) => ({
                            sessionId: session!.id,
                            playerName: player.name,
                            score: player.score
                        }));

                        await db.insert(playerScores).values(scoresToInsert);
                        console.log(`Final scores saved to Postgres for session ${session!.id}`);
                    } catch (error) {
                        console.error(" Failed to save to Postgres:", error);
                    }
                }

                await RoomManager.deleteRoom(pin!); // Nuke from Redis

                ws.close(1000, "Game Ended");
                if (playersInRoom) {
                    playersInRoom.forEach((playerSocket) => playerSocket.close(1000, "Game Ended"));
                }

                break;
            }
            default:
                ws.send(JSON.stringify({
                    event: "error",
                    message: "Unknown action"
                }));

        }
    } catch (err) {
        console.error("Error handling game message in socket: ", err);
        ws.send(JSON.stringify({ type: "error", message: "An error occurred while processing your request." }));
    }
}

export const handleDisconnect = (ws: WebSocket) => {
    for (const [pin, socket] of hostConnections.entries()) {
        if (socket === ws) {
            hostConnections.delete(pin); // early exit
            if (roomTimers.has(pin)) {
                clearTimeout(roomTimers.get(pin)!);
                roomTimers.delete(pin);
            }

            console.log(`Cleaned up dead Host connection for room ${pin}`);
            return;
        }
    }

    for (const [pin, socketSet] of playerConnections.entries()) {
        if (socketSet.has(ws)) {
            socketSet.delete(ws);
            console.log(`Cleaned up dead Player connection from room ${pin}`);
            return;
        }
    }
}