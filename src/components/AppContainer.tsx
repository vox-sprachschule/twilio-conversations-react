import React, { useState, useEffect, useMemo, useRef } from "react";
import { bindActionCreators } from "redux";
import { useDispatch, useSelector } from "react-redux";

import {
  Message,
  Conversation,
  Participant,
  Client,
  ConnectionState,
} from "@twilio/conversations";
import { Box } from "@twilio-paste/core";

import { actionCreators, AppState } from "../store";
import ConversationContainer from "./conversations/ConversationContainer";
import {
  AddMessagesType,
  SetParticipantsType,
  SetUnreadMessagesType,
} from "../types";
import { getToken } from "../api";
import useAppAlert from "../hooks/useAppAlerts";
import Notifications from "./Notifications";
import stylesheet from "../styles";
import {
  handlePromiseRejection,
  unexpectedErrorNotification,
} from "../helpers";
import AppHeader from "./AppHeader";
import { isParentOrigin, requestTokenFromParent } from "../parent-page";

import {
  initFcmServiceWorker,
  subscribeFcmNotifications,
  showNotification,
} from "../firebase-support";

async function loadUnreadMessagesCount(
  convo: Conversation,
  updateUnreadMessages: SetUnreadMessagesType
) {
  let count = 0;

  try {
    count =
      (await convo.getUnreadMessagesCount()) ??
      (await convo.getMessagesCount());
  } catch (e) {
    console.error("getUnreadMessagesCount threw an error", e);
  }

  updateUnreadMessages(convo.sid, count);
}

async function handleParticipantsUpdate(
  participant: Participant,
  updateParticipants: SetParticipantsType
) {
  const result = await participant.conversation.getParticipants();
  updateParticipants(result, participant.conversation.sid);
}

const AppContainer: React.FC = () => {
  /* eslint-disable */
  const [connectionState, setConnectionState] = useState<ConnectionState>();
  const [client, setClient] = useState<Client>();
  const token = useSelector((state: AppState) => state.token);
  const conversations = useSelector((state: AppState) => state.convos);
  const sid = useSelector((state: AppState) => state.sid);
  const sidRef = useRef("");
  const [alertsExist, AlertsView] = useAppAlert();
  sidRef.current = sid;

  const username = localStorage.getItem("username");
  const password = localStorage.getItem("password");

  const dispatch = useDispatch();
  const {
    upsertMessages,
    updateLoadingState,
    updateParticipants,
    updateUser,
    updateUnreadMessages,
    startTyping,
    endTyping,
    upsertConversation,
    login,
    removeMessages,
    removeConversation,
    updateCurrentConversation,
    addNotifications,
    logout,
    clearAttachments,
    updateTimeFormat,
    updateLocal,
  } = bindActionCreators(actionCreators, dispatch);

  const updateTypingIndicator = (
    participant: Participant,
    sid: string,
    callback: (sid: string, user: string) => void
  ) => {
    const {
      // eslint-disable-next-line @typescript-eslint/ban-ts-comment
      // @ts-ignore
      attributes: { friendlyName },
      identity,
    } = participant;
    if (identity === localStorage.getItem("username")) {
      return;
    }
    callback(sid, identity || friendlyName || "");
  };


  useEffect(() => {
    initFcmServiceWorker().catch(() => {
      console.error(
        "FCM initialization failed: no push notifications will be available"
      );
    });
  }, []);

  useEffect(() => {
    const client = new Client(token);
    setClient(client);

    window.addEventListener(
      "message",
      async function (event) {
        console.log(event);

        // eslint-disable-next-line @typescript-eslint/ban-ts-comment
        // @ts-ignore
        const origin = event.origin || event.originalEvent.origin; // For Chrome, the origin property is in the event.originalEvent object.
        console.log("ORIGIN", origin);
        if (!isParentOrigin(origin)) {
          console.error("Wrong origin " + origin);
          return;
        }

        if (typeof event.data == "object" && event.data.call === "upsertConvo") {
          setTimeout(async () => {
            const convo = await client!.getConversationBySid(event.data.conversation_sid)
            if (convo) {
              await handlePromiseRejection(
                () => upsertConversation(convo),
                addNotifications
              );

              updateCurrentConversation(event.data.conversation_sid)

              // Only the opened conversation gets its participants loaded; MessagesBox loads its messages.
              await handlePromiseRejection(
                async () =>
                  updateParticipants(await convo.getParticipants(), convo.sid),
                addNotifications
              );
            } else {
              alert('Conversation SID: ' + event.data.conversation_sid + ' not found')
            }
          }, 2000)
        }
      },
      false
    );

    const fcmInit = async () => {
      await subscribeFcmNotifications(client);
    };

    fcmInit().catch(() => {
      console.error(
        "FCM initialization failed: no push notifications will be available"
      );
    });

    // Fires at start for every conversation the user is in, and the back office adds a manager to each one they ever
    // opened: hundreds. Loading the participants and messages of all of them at once timed the connection out
    // ("Twilsock: request timeout") and held up sending, so they are loaded only for the opened one (upsertConvo).
    client.on("conversationJoined", (conversation) => {
      upsertConversation(conversation);

      conversation.on("typingStarted", (participant) => {
        handlePromiseRejection(
          () =>
            updateTypingIndicator(participant, conversation.sid, startTyping),
          addNotifications
        );
      });

      conversation.on("typingEnded", async (participant) => {
        await handlePromiseRejection(
          async () =>
            updateTypingIndicator(participant, conversation.sid, endTyping),
          addNotifications
        );
      });
    });

    client.on("conversationRemoved", async (conversation: Conversation) => {
      updateCurrentConversation("");
      await handlePromiseRejection(async () => {
        removeConversation(conversation.sid);
        updateParticipants([], conversation.sid);
      }, addNotifications);
    });
    client.on("messageAdded", async (message: Message) => {
      await upsertMessage(message, upsertMessages, updateUnreadMessages);
      if (message.author === localStorage.getItem("username")) {
        clearAttachments(message.conversation.sid, "-1");
      }
    });
    client.on("userUpdated", async (event) => {
      await updateUser(event.user);
    });
    // The SDK reports participant changes in all the user's conversations; only the opened one's are shown.
    const refreshParticipants = async (participant: Participant) => {
      if (participant.conversation.sid !== sidRef.current) {
        return;
      }

      await handlePromiseRejection(
        async () => handleParticipantsUpdate(participant, updateParticipants),
        addNotifications
      );
    };
    client.on("participantLeft", refreshParticipants);
    client.on("participantUpdated", ({ participant }) =>
      refreshParticipants(participant)
    );
    client.on("participantJoined", refreshParticipants);
    client.on("conversationUpdated", async ({ conversation }) => {
      await handlePromiseRejection(
        () => upsertConversation(conversation),
        addNotifications
      );
    });

    client.on("messageUpdated", async ({ message }) => {
      await handlePromiseRejection(
        async () =>
          upsertMessage(message, upsertMessages, updateUnreadMessages),
        addNotifications
      );
    });

    client.on("messageRemoved", async (message) => {
      await handlePromiseRejection(
        () => removeMessages(message.conversation.sid, [message]),
        addNotifications
      );
    });

    client.on("pushNotification", (event) => {
      // @ts-ignore
      if (event.type !== "twilio.conversations.new_message") {
        return;
      }

      if (Notification.permission === "granted") {
        showNotification(event);
      } else {
        console.log("Push notification is skipped", Notification.permission);
      }
    });

    // Only fetches the token: the effect below hands it to the client, which also reconnects with it after expiry.
    const refreshToken = async () => {
      // The back office answers with setJwt, which App turns into login(token).
      if (requestTokenFromParent()) {
        return;
      }

      if (username && password) {
        login(await getToken(username, password));
      }
    };
    client.on("tokenAboutToExpire", refreshToken);
    client.on("tokenExpired", refreshToken);

    client.on("connectionStateChanged", (state) => {
      setConnectionState(state);
    });

    updateLoadingState(false);

    return () => {
      client?.removeAllListeners();
    };
  }, []);

  // A token that came after the client was created: the back office sends a fresh one every 20 minutes, and
  // refreshToken fetches one when the client reports its token expiring. A token the client already has is a no-op.
  useEffect(() => {
    if (!client || !token) {
      return;
    }

    client
      .updateToken(token)
      .catch((e) => unexpectedErrorNotification(e.message, addNotifications));
  }, [client, token]);

  useEffect(() => {
    const abortController = new AbortController();
    const use24hTimeFormat = localStorage.getItem("use24hTimeFormat");
    if (use24hTimeFormat !== null) {
      updateTimeFormat(true);
    }
    const local = localStorage.getItem("local") || "en-US";
    updateLocal(local);

    return () => {
      abortController.abort();
    };
  }, []);

  async function upsertMessage(
    message: Message,
    upsertMessages: AddMessagesType,
    updateUnreadMessages: SetUnreadMessagesType
  ) {
    // Messages of other conversations are not kept: a conversation loads its own when it opens (MessagesBox), and
    // keeping a few early ones would make it skip loading the rest.
    if (sidRef.current !== message.conversation.sid) {
      return;
    }

    //transform the message and add it to redux
    await handlePromiseRejection(async () => {
      await message.conversation.advanceLastReadMessageIndex(message.index);
      upsertMessages(message.conversation.sid, [message]);
      await loadUnreadMessagesCount(message.conversation, updateUnreadMessages);
    }, addNotifications);
  }

  const openedConversation = useMemo(
    () => conversations.find((convo) => convo.sid === sid),
    [sid, conversations]
  );

  return (
    <Box style={stylesheet.appWrapper}>
      <AlertsView />
      <Notifications />
      <Box>
        <AppHeader
          user={username ?? ""}
          client={client}
          onSignOut={async () => {
            logout();

            // unregister service workers
            const registrations =
              await navigator.serviceWorker.getRegistrations();
            for (let registration of registrations) {
              registration.unregister();
            }
          }}
          connectionState={connectionState ?? "disconnected"}
        />
      </Box>
      <Box style={stylesheet.appContainer(alertsExist)}>
        <Box style={stylesheet.messagesWrapper}>
          <ConversationContainer
            conversation={openedConversation}
            client={client}
          />
        </Box>
      </Box>
    </Box>
  );
};

export default AppContainer;
