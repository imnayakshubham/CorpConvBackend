const Comment = require("../models/commentModel");
const Post = require("../models/postModel");
const { populateChildComments } = require("../utils/utils");
const { getIo } = require("../utils/socketManger");
const notificationService = require("../utils/notificationService");
const cache = require("../redisClient/cacheHelper");
const TTL = require("../redisClient/cacheTTL");
const { stripAllHtml } = require("../utils/sanitize");
const { clampLimit } = require("../utils/pagination");



// app.post('/api/comments',
const postComments = async (req, res) => {
    try {
        const { comment, post_id, parent_comment_id, comment_id } = req.body;
        const commented_by = req.user._id;

        // Create a new comment
        const newComment = await Comment.create({
            comment: stripAllHtml(comment),
            commented_by,
            post_id,
            parent_comment_id,
        });

        // Update Post's comments array
        await Post.findByIdAndUpdate(
            post_id,
            { $addToSet: { comments: newComment._id } },
            { new: true }
        );

        // Invalidate comments cache for this post
        const commentsKey = cache.generateKey('comments', 'post', post_id);
        await cache.del(commentsKey);

        // Populate the new comment with user info
        const populatedComment = await Comment.findById(newComment._id)
            .populate('commented_by', 'public_user_name is_email_verified avatar_config');

        res.status(201).json({
            status: 'Success',
            message: 'Comment added successfully',
            data: {
                comment: populatedComment,
                post_id
            },
        });

        // Emit socket event for real-time updates
        const io = getIo();
        io.emit('listen_comment_created', { post_id, comment: populatedComment });

        // Notify post owner about the new comment
        Post.findById(post_id).select("posted_by").lean()
          .then((post) => {
            if (post) {
              notificationService.createAndEmit({
                actorId: commented_by,
                receiverId: post.posted_by,
                type: "COMMENT",
                targetId: post_id,
                targetType: "post",
              });
            }
          })
          .catch(() => {});
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};

const postReplyComments = async (req, res) => {
    try {
        const { post_id, parent_comment_id, comment } = req.body;
        const commented_by = req.user._id;

        // Create a new comment as a reply
        const newComment = await Comment.create({
            comment: stripAllHtml(comment),
            commented_by,
            post_id,
            parent_comment_id,
        });

        // Add new comment to the child comments of parent
        await Comment.findByIdAndUpdate(
            parent_comment_id,
            { $addToSet: { nested_comments: newComment._id } },
            { new: true }
        );

        // Invalidate caches for this post and parent comment replies
        const commentsKey = cache.generateKey('comments', 'post', post_id);
        const repliesKey = cache.generateKey('comments', 'replies', parent_comment_id);
        await cache.del(commentsKey, repliesKey);

        // Populate the new reply comment with user info
        const populatedReply = await Comment.findById(newComment._id)
            .populate('commented_by', 'public_user_name is_email_verified avatar_config');

        res.status(201).json({
            status: 'Success',
            message: 'Reply added successfully',
            data: {
                comment: populatedReply,
                post_id,
                parent_comment_id
            },
        });

        // Emit socket event for real-time updates
        const io = getIo();
        io.emit('listen_comment_reply', { post_id, comment: populatedReply, parent_comment_id });

        // Notify parent comment owner about the reply
        Comment.findById(parent_comment_id).select("commented_by").lean()
          .then((parentComment) => {
            if (parentComment) {
              notificationService.createAndEmit({
                actorId: commented_by,
                receiverId: parentComment.commented_by,
                type: "REPLY",
                targetId: post_id,
                targetType: "post",
              });
            }
          })
          .catch(() => {});
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};

// app.get('/api/comments/:post_id',

const getComment = async (req, res) => {
    try {
        const post_id = req.params.post_id;
        const comments = await Comment.find({ post_id }).populate('commented_by nested_comments');

        res.json(comments);
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};

const likeComment = async (req, res) => {
    const { comment_id, parent_comment_id, post_id } = req.body;
    try {
        const commentData = await Comment.findById(comment_id);
        if (!commentData) {
            return res.status(404).json({
                status: 'Failed',
                message: 'Comment not found',
                data: null
            });
        }

        const userId = req.user._id;
        const isAlreadyUpvoted = commentData.upvoted_by.includes(userId);
        const action = isAlreadyUpvoted ? 'removed' : 'added';

        // Update upvote status
        const updateOp = isAlreadyUpvoted
            ? { $pull: { upvoted_by: userId } }
            : { $addToSet: { upvoted_by: userId } };

        const updatedComment = await Comment.findByIdAndUpdate(
            comment_id,
            updateOp,
            { new: true }
        ).select('upvoted_by');

        if (updatedComment) {
            // Minimal payload for response
            const minimalPayload = {
                comment_id,
                post_id,
                upvoted_by: updatedComment.upvoted_by,
                action,
                user_id: userId.toString()
            };

            // Emit socket event for real-time updates
            const io = getIo();
            io.emit('listen_comment_like', minimalPayload);

            return res.status(200).json({
                status: 'Success',
                data: minimalPayload,
                message: action === 'removed' ? "Comment Upvote removed successfully" : "Comment Upvote added successfully"
            });
        }
    } catch (error) {
        console.error(error);
        return res.status(500).json({
            status: 'Failed',
            message: 'Internal Server Error',
            data: null
        });
    }
}

// app.put('/api/comments/:comment_id',
const updateComment = async (req, res) => {
    try {
        const comment_id = req.params.comment_id;
        const { comment } = req.body;

        const updatedComment = await Comment.findByIdAndUpdate(comment_id, { comment: stripAllHtml(comment) }, { new: true });

        res.json(updatedComment);
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
}

const deleteComment = async (req, res) => {
    try {
        const { comment_id, post_id } = req.body;

        const updatedComment = await Comment.findByIdAndUpdate(
            { _id: comment_id },
            { $set: { access: false } },
            { new: true }
        ).select('_id post_id access parent_comment_id');

        if (updatedComment) {
            // Invalidate caches
            const commentsKey = cache.generateKey('comments', 'post', post_id || updatedComment.post_id);
            const keysToDelete = [commentsKey];

            // If this comment has a parent, also invalidate replies cache
            if (updatedComment.parent_comment_id) {
                const repliesKey = cache.generateKey('comments', 'replies', updatedComment.parent_comment_id);
                keysToDelete.push(repliesKey);
            }
            await cache.del(keysToDelete);

            // Minimal payload for response
            const minimalPayload = {
                comment_id,
                post_id: post_id || updatedComment.post_id,
                deleted: true
            };

            // Emit socket event for real-time updates
            const io = getIo();
            io.emit('listen_comment_deleted', minimalPayload);

            return res.status(200).json({
                status: 'Success',
                data: minimalPayload,
                message: "Comment deleted successfully"
            });
        }

        return res.status(404).json({
            status: 'Failed',
            message: 'Comment not found',
            data: null
        });
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
}


// Fetch top-level comments for a post with pagination
const getPostComments = async (req, res) => {
    try {
        const { post_id } = req.params;
        const { limit, cursor } = req.query;
        const limitNum = clampLimit(limit, 10);

        // Only cache the default first page (no cursor, no custom limit)
        const shouldCache = !cursor && !limit;
        const cacheKey = shouldCache ? cache.generateKey('comments', 'post', post_id) : null;

        // Try to get from cache for first page
        if (shouldCache) {
            const cached = await cache.get(cacheKey);
            if (cached) {
                return res.json({
                    status: true,
                    data: cached,
                    cached: true
                });
            }
        }

        const query = {
            post_id,
            parent_comment_id: { $exists: false },
            access: { $ne: false }
        };

        if (cursor) {
            query._id = { $lt: cursor };
        }

        const comments = await Comment.find(query)
            .sort({ createdAt: -1 })
            .limit(limitNum + 1)
            .populate('commented_by', 'public_user_name is_email_verified avatar_config user_public_profile_pic');

        // Add reply_count for each comment (not full replies)
        const commentsWithReplyCount = await Promise.all(
            comments.slice(0, limitNum).map(async (comment) => {
                const replyCount = await Comment.countDocuments({
                    parent_comment_id: comment._id,
                    access: { $ne: false }
                });
                return { ...comment.toObject(), reply_count: replyCount };
            })
        );

        const hasMore = comments.length > limitNum;
        const nextCursor = hasMore ? comments[limitNum - 1]._id : null;

        const responseData = {
            comments: commentsWithReplyCount,
            nextCursor,
            hasMore
        };

        // Cache first page results
        if (shouldCache) {
            await cache.set(cacheKey, responseData, TTL.COMMENTS_LIST);
        }

        res.json({
            status: true,
            data: responseData
        });
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};

// Fetch replies for a specific comment with pagination
const getCommentReplies = async (req, res) => {
    try {
        const { comment_id } = req.params;
        const { limit, cursor } = req.query;
        const limitNum = clampLimit(limit, 5);

        // Only cache the default first page (no cursor, no custom limit)
        const shouldCache = !cursor && !limit;
        const cacheKey = shouldCache ? cache.generateKey('comments', 'replies', comment_id) : null;

        // Try to get from cache for first page
        if (shouldCache) {
            const cached = await cache.get(cacheKey);
            if (cached) {
                return res.json({
                    status: true,
                    data: cached,
                    cached: true
                });
            }
        }

        const query = {
            parent_comment_id: comment_id,
            access: { $ne: false }
        };

        if (cursor) {
            query._id = { $lt: cursor };
        }

        const replies = await Comment.find(query)
            .sort({ createdAt: -1 })
            .limit(limitNum + 1)
            .populate('commented_by', 'public_user_name is_email_verified avatar_config user_public_profile_pic');

        // Add reply_count for nested replies
        const repliesWithCount = await Promise.all(
            replies.slice(0, limitNum).map(async (reply) => {
                const replyCount = await Comment.countDocuments({
                    parent_comment_id: reply._id,
                    access: { $ne: false }
                });
                return { ...reply.toObject(), reply_count: replyCount };
            })
        );

        const hasMore = replies.length > limitNum;
        const nextCursor = hasMore ? replies[limitNum - 1]._id : null;

        const responseData = {
            replies: repliesWithCount,
            nextCursor,
            hasMore
        };

        // Cache first page results
        if (shouldCache) {
            await cache.set(cacheKey, responseData, TTL.COMMENTS_LIST);
        }

        res.json({
            status: true,
            data: responseData
        });
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
}


module.exports = { postComments, getComment, updateComment, deleteComment, postReplyComments, likeComment, deleteComment, getCommentReplies, getPostComments };
