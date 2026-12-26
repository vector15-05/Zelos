import { afterEach, beforeEach, expect, mock, setSystemTime, test } from "bun:test";

const QUESTIONS = [
    { questionText: "First?", timeLimit: 20, options: [{ text: "no", isCorrect: false }, { text: "yes", isCorrect: true }] },
    { questionText: "Second?", timeLimit: 10, options: [{ text: "yes", isCorrect: true }, { text: "no", isCorrect: false }] },
];
const scores = new Map<string, number>();
let pin = "10000";

// In-memory stand-ins for Redis and Postgres
mock.module("../services/RoomManager", () => ({
    RoomManager: {
        createRoom: async () => pin,
        joinRoom: async (_pin: string, name: string) => { scores.set(name, 0); return true; },
        hasPlayer: async (_pin: string, name: string) => scores.has(name),
        getQuestion: async (_pin: string, index: number) => QUESTIONS[index] ?? null,
        submitScore: async (_pin: string, name: string, points: number) => {
            scores.set(name, scores.get(name)! + points);
            return scores.get(name)!;
        },
        getLeaderboard: async () => [...scores].map(([name, score]) => ({ name, score })),
        getQuizId: async () => null,
        deleteRoom: async () => {},
    },
}));
mock.module("@zelos/db", () => ({ db: {}, gameSessions: {}, playerScores: {} }));

const { gameHandler } = await import("./gameHandler");

class FakeSocket {
    readyState = 1; // OPEN
    sent: any[] = [];
    send(data: string) { this.sent.push(JSON.parse(data)); }
    close() { this.readyState = 3; }
    get last() { return this.sent.at(-1); }
}
const send = (ws: FakeSocket, message: object) => gameHandler(ws as any, JSON.stringify(message));

let host: FakeSocket, player: FakeSocket;
const answer = (extra: object = {}) =>
    send(player, { action: "SUBMIT_ANSWER", pin, playerName: "Ada", answerId: 1, questionNumber: 1, ...extra });

beforeEach(async () => {
    setSystemTime(new Date("2026-01-01T00:00:00Z"));
    pin = String(Number(pin) + 1);
    scores.clear();
    host = new FakeSocket();
    player = new FakeSocket();
    await send(host, { action: "CREATE_ROOM", quizId: "quiz" });
    await send(player, { action: "JOIN_ROOM", pin, playerName: "Ada" });
    await send(host, { action: "START_GAME", pin });
});
afterEach(async () => {
    await send(host, { action: "END_GAME", pin });
    setSystemTime();
});

const later = (seconds: number) => setSystemTime(new Date(Date.now() + seconds * 1000));

test("host and players get the same question, encoded once, without the answer", () => {
    expect(player.last).toEqual({
        event: "question_active", questionNumber: 1, questionText: "First?", timeLimit: 20,
        options: [{ id: 0, text: "no" }, { id: 1, text: "yes" }],
    });
    expect(host.last).toEqual(player.last);
});

test("a correct answer scores and a wrong one doesn't", async () => {
    await answer();
    expect(player.last).toEqual({ event: "answer_received", isCorrect: true, pointsEarned: 1000 });

    const other = new FakeSocket();
    await send(other, { action: "JOIN_ROOM", pin, playerName: "Bob" });
    await send(other, { action: "SUBMIT_ANSWER", pin, playerName: "Bob", answerId: 0, questionNumber: 1 });
    expect(other.last).toEqual({ event: "answer_received", isCorrect: false, pointsEarned: 0 });
});

test("only the first answer counts, even when two arrive together", async () => {
    await Promise.all([answer(), answer()]);
    await answer();
    expect(scores.get("Ada")).toBe(1000);
    expect(player.last.message).toBe("You already answered this question");
});

test("the speed bonus uses the server's clock, not the client's", async () => {
    later(10);
    await answer({ timeTaken: 0 });
    expect(player.last.pointsEarned).toBe(750);
});

test("answers after the deadline are rejected", async () => {
    later(20);
    await answer();
    expect(scores.get("Ada")).toBe(0);
    expect(player.last.message).toStartWith("Time is up");
});

test("only the active question can be answered", async () => {
    await answer({ questionNumber: 2, answerId: 0 });
    expect(scores.get("Ada")).toBe(0);
    expect(player.last.message).toBe("That question isn't active");
});

test("a player can't answer under another name", async () => {
    scores.set("Bob", 0);
    await answer({ playerName: "Bob" });
    expect(scores.get("Bob")).toBe(0);
    expect(player.last.message).toBe("Join the room before answering");
});

test("the next question can be answered, and a reconnecting player gets the right one", async () => {
    await answer();
    await send(host, { action: "NEXT_QUESTION", pin, questionNumber: 2 });
    expect(player.last).toMatchObject({ event: "question_active", questionNumber: 2, questionText: "Second?" });

    later(4);
    player = new FakeSocket();
    await send(player, { action: "RECONNECT", pin, playerName: "Ada" });
    expect(player.last).toEqual({
        event: "question_active", questionNumber: 2, questionText: "Second?", timeLimit: 6,
        options: [{ id: 0, text: "yes" }, { id: 1, text: "no" }],
    });
    await answer({ questionNumber: 2, answerId: 0 });
    expect(scores.get("Ada")).toBe(1000 + 800);
});
